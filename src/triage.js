// Timing + rolling-counter triage of a CAN log.
// Core idea: a timing gap alone says "frames missing"; the rolling counter across the gap says why.
//   counter +1        -> sender never transmitted (stall)
//   counter +missed+1 -> sender transmitted, receiver/logger never saw them (lost)
//   counter -> 0      -> node restarted (reboot)
import { rawValue } from './dbc.js';

const ERR_BITS = [[0x1, 'tx-timeout'], [0x2, 'lost-arbitration'], [0x4, 'controller'], [0x8, 'protocol'],
  [0x10, 'transceiver'], [0x20, 'no-ack'], [0x40, 'bus-off'], [0x80, 'bus-error'], [0x100, 'restarted']];
const SEVERITY = { reboot: 'error', stopped: 'error', frames_lost: 'warn', sender_stall: 'warn', gap: 'warn',
  stale_counter: 'warn', jitter: 'warn', bus_load: 'warn', late_start: 'info' };
const COUNTER_NAME = /count|cnt|alive|roll|seq/i;

export const hexId = (id, ext) => id.toString(16).toUpperCase().padStart(ext ? 8 : 3, '0');
const mod = (a, m) => ((a % m) + m) % m;

function median(a) {
  const s = Float64Array.from(a).sort(), n = s.length;
  return n ? (n % 2 ? s[n >> 1] : (s[n / 2 - 1] + s[n / 2]) / 2) : NaN;
}
function quantile(a, q) {
  const s = Float64Array.from(a).sort();
  return s.length ? s[Math.max(0, Math.ceil(q * s.length) - 1)] : NaN;
}

export function triage(frames, { bitrate = 500000, dbc = null } = {}) {
  if (!frames.length) return { t0: 0, t1: 0, nFrames: 0, nErr: 0, streams: [], events: [], busLoad: {} };
  for (let i = 1; i < frames.length; i++) {
    if (frames[i].t < frames[i - 1].t) { frames = [...frames].sort((a, b) => a.t - b.t); break; }
  }
  const t0 = frames[0].t, t1 = frames[frames.length - 1].t;
  const groups = new Map(), errs = [];
  for (const f of frames) {
    if (f.err) { errs.push(f); continue; }
    const k = `${f.bus} ${hexId(f.id, f.ext)}`;
    let g = groups.get(k);
    if (!g) groups.set(k, (g = []));
    g.push(f);
  }
  const events = errorBursts(errs);
  const streams = [];
  for (const [key, fr] of groups) {
    const { stream, ev } = analyzeStream(key, fr, t0, t1, dbc);
    streams.push(stream);
    events.push(...ev);
  }
  const busLoad = loadPerBus(frames, bitrate, t0, t1);
  for (const [bus, l] of Object.entries(busLoad)) {
    if (l.peak > 0.7) events.push({ type: 'bus_load', key: bus, t: l.peakT, dur: 0.1, peak: l.peak });
  }
  for (const e of events) {
    e.severity ??= SEVERITY[e.type];
    e.msg = describe(e);
  }
  events.sort((a, b) => a.t - b.t);
  streams.sort((a, b) => (a.key < b.key ? -1 : 1));
  for (const s of streams) s.issues = events.filter(e => e.key === s.key).length;
  return { t0, t1, nFrames: frames.length, nErr: errs.length, streams, events, busLoad };
}

function errorBursts(errs) {
  const out = [];
  let b = null;
  for (const f of errs) {
    if (b && f.bus === b.key && f.t - b.last <= 0.05) { b.n++; b.last = f.t; b.mask |= f.id; }
    else out.push((b = { type: 'error_burst', key: f.bus, t: f.t, last: f.t, n: 1, mask: f.id }));
  }
  for (const b of out) {
    b.classes = ERR_BITS.filter(([bit]) => b.mask & bit).map(([, n]) => n);
    b.dur = b.last - b.t;
    b.severity = b.classes.includes('bus-off') ? 'error' : 'warn';
  }
  return out;
}

// Rolling counter: DBC signal named like a counter, else auto-detect a byte/nibble that steps +1 mod M.
function findCounter(fr, msg) {
  const sig = msg?.signals.find(s => COUNTER_NAME.test(s.name) && !s.signed && s.length <= 16 && s.muxVal === null);
  if (sig) return { label: sig.name, mod: 2 ** sig.length, get: f => rawValue(f.data, sig) ?? NaN };
  if (fr.length < 16) return null;
  fr = fr.slice(0, 4000); // a counter is obvious long before that
  let nb = 8;
  for (const f of fr) nb = Math.min(nb, f.data.length);
  let best = null;
  for (let b = 0; b < nb; b++) {
    for (const [label, m, get] of [
      [`byte ${b}`, 256, f => f.data[b]],
      [`byte ${b} low nibble`, 16, f => f.data[b] & 15],
      [`byte ${b} high nibble`, 16, f => f.data[b] >> 4],
    ]) {
      let ok = 0;
      for (let i = 1; i < fr.length; i++) if (mod(get(fr[i]) - get(fr[i - 1]), m) === 1) ok++;
      const score = ok / (fr.length - 1);
      if (score >= 0.8 && (!best || score > best.score + 0.005 || (score > best.score - 0.005 && m > best.mod))) {
        best = { label, mod: m, get, score };
      }
    }
  }
  return best;
}

function classifyGap(a, b, m, missed, ratio) {
  const step = mod(b - a, m);
  const base = { from: a, to: b, step };
  const offGrid = Math.abs(ratio - Math.round(ratio)) > 0.25; // restarts lose the old transmit phase
  if (!Number.isFinite(step)) return { ...base, type: 'gap' };
  if (b === 0 && (offGrid || (step !== 1 && step !== mod(missed + 1, m)))) return { ...base, type: 'reboot' };
  if (step === 1) return { ...base, type: 'sender_stall' };
  if (step === mod(missed + 1, m)) return { ...base, type: 'frames_lost' };
  return { ...base, type: 'frames_lost', mismatch: true };
}

function analyzeStream(key, fr, t0, t1, dbc) {
  const n = fr.length, f0 = fr[0];
  const msg = dbc?.messages.get(f0.id);
  const ctr = findCounter(fr, msg);
  const stream = {
    key, bus: f0.bus, id: f0.id, ext: f0.ext, name: msg?.name ?? null, n, frames: fr,
    periodic: false, period: null, jitter: null, counter: ctr && { label: ctr.label, mod: ctr.mod },
  };
  const ev = [];
  const v = ctr ? fr.map(ctr.get) : null;
  const gapAt = new Set();

  if (n >= 8) {
    const d = new Float64Array(n - 1);
    for (let i = 1; i < n; i++) d[i - 1] = fr[i].t - fr[i - 1].t;
    const p = median(d);
    const dev = [];
    for (const x of d) if (Math.abs(x / p - 1) < 0.5) dev.push(Math.abs(x / p - 1));
    if (p > 0 && dev.length >= 0.6 * d.length) {
      Object.assign(stream, { periodic: true, period: p, jitter: quantile(dev, 0.99) });
      const thr = p * Math.max(1.5, 1 + 4 * 1.4826 * median(dev)); // 4 robust sigmas, never below 1.5 periods
      for (let i = 1; i < n; i++) {
        const gap = d[i - 1];
        if (gap <= thr) continue;
        gapAt.add(i);
        const missed = Math.max(1, Math.round(gap / p) - 1);
        const e = { key, t: fr[i - 1].t, dur: gap, missed, period: p };
        Object.assign(e, v ? classifyGap(v[i - 1], v[i], ctr.mod, missed, gap / p) : { type: 'gap' });
        ev.push(e);
      }
      if (stream.jitter > 0.25) ev.push({ type: 'jitter', key, t: f0.t, dur: 0, period: p, jitter: stream.jitter });
      if (t1 - fr[n - 1].t > Math.max(3 * p, 0.05)) ev.push({ type: 'stopped', key, t: fr[n - 1].t, dur: t1 - fr[n - 1].t, period: p });
      if (f0.t - t0 > Math.max(3 * p, 0.05)) ev.push({ type: 'late_start', key, t: f0.t, dur: f0.t - t0, period: p });
    }
  }

  if (v) {
    let run = 0;
    for (let i = 1; i <= n; i++) {
      if (i < n && v[i] === v[i - 1] && !gapAt.has(i)) { run++; continue; }
      if (run >= 2) ev.push({ type: 'stale_counter', key, t: fr[i - run].t, frames: run + 1, value: v[i - 1], dur: fr[i - 1].t - fr[i - run - 1].t });
      run = 0;
      if (i === n || gapAt.has(i)) continue;
      const step = mod(v[i] - v[i - 1], ctr.mod);
      if (step > 1) { // counter skipped with no timing gap: event-driven stream or jitter hid the gap
        ev.push({ key, t: fr[i - 1].t, dur: fr[i].t - fr[i - 1].t, from: v[i - 1], to: v[i], step, missed: step - 1,
          type: v[i] === 0 ? 'reboot' : 'frames_lost', counterOnly: true });
      }
    }
  }
  return { stream, ev };
}

function loadPerBus(frames, bitrate, t0, t1) {
  const W = 0.1, per = {};
  for (const f of frames) {
    if (f.err) continue;
    const b = (per[f.bus] ??= { bits: 0, win: new Map() });
    const bits = (f.ext ? 67 : 47) + 8 * Math.min(f.data.length, 8); // nominal, no bit stuffing
    b.bits += bits;
    const w = Math.floor((f.t - t0) / W);
    b.win.set(w, (b.win.get(w) ?? 0) + bits);
  }
  const out = {};
  for (const [bus, b] of Object.entries(per)) {
    let pk = 0, pw = 0;
    for (const [w, x] of b.win) if (x > pk) { pk = x; pw = w; }
    out[bus] = { mean: b.bits / (bitrate * Math.max(t1 - t0, W)), peak: pk / (bitrate * W), peakT: t0 + pw * W };
  }
  return out;
}

const ms = s => (s >= 1 ? `${s.toFixed(2)} s` : `${(s * 1000).toFixed(1)} ms`);

export function describe(e) {
  const c = e.from !== undefined ? `counter ${e.from}→${e.to}` : '';
  switch (e.type) {
    case 'frames_lost':
      return e.counterOnly
        ? `Counter jumped ${e.from}→${e.to}: ${e.missed} frame(s) sent but never logged. Suspect receiver/logger overrun or TX queue drop.`
        : `${e.missed} frame(s) missing over ${ms(e.dur)}; ${c} ${e.mismatch ? `(expected +${e.missed + 1}, got +${e.step})` : 'skipped them'}, so the sender produced them but they never reached the log. Suspect receiver/logger overrun or TX queue drop.`;
    case 'sender_stall':
      return `No frames for ${ms(e.dur)} (~${e.missed} periods) but ${c} did not skip: the sender stopped transmitting. Suspect task overrun, blocking call, or CPU starvation on the sending node.`;
    case 'reboot':
      return `${e.counterOnly ? 'Counter' : `Silent for ${ms(e.dur)}, then counter`} restarted at 0 (${c}). Suspect node reset: brown-out, watchdog, or firmware crash.`;
    case 'gap':
      return `No frames for ${ms(e.dur)} (~${e.missed} missed). No rolling counter found, so sender vs. receiver cannot be told apart.`;
    case 'stopped':
      return `Last frame here, then silent for the remaining ${ms(e.dur)}. Node powered off, unplugged, or bus-off.`;
    case 'late_start':
      return `First frame ${ms(e.dur)} after log start. Node booted late or joined after a reset.`;
    case 'stale_counter':
      return `Counter stuck at ${e.value} for ${e.frames} frames (${ms(e.dur)}) while timing stayed normal: TX scheduler alive, payload not updated. Suspect hung application loop or stale buffer.`;
    case 'error_burst':
      return `${e.n} error frame(s) in ${ms(e.dur)}: ${e.classes.join(', ') || 'unclassified'}. Suspect wiring, termination, bitrate mismatch, or a node going bus-off.`;
    case 'jitter':
      return `Period ${ms(e.period)} with p99 deviation ${(e.jitter * 100).toFixed(0)}%. Suspect overloaded sender or arbitration contention.`;
    case 'bus_load':
      return `Bus load peaked at ${(e.peak * 100).toFixed(0)}% (100 ms window, nominal bits, no stuffing). Low-priority IDs will start missing deadlines.`;
  }
  return e.type;
}
