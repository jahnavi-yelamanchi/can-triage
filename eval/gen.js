// Synthetic candump logs with injected faults and ground truth.
// Fault model:
//   frames_lost   k frames produced (counter advances) but absent from the log
//   sender_stall  sender skips k periods (counter does not advance)
//   reboot        silence 200-800 ms, new transmit phase, counter restarts at 0
//   stale_counter k frames repeat the previous counter value, timing normal
//   stopped       stream ends early
//   jitter        stream timing noise sigma 15-25% of period (stream-level)
//   error_burst   3-20 error frames within 20 ms
import { hexId } from '../src/triage.js';

export const T0 = 1700000000;
const GAP_TYPES = ['frames_lost', 'sender_stall', 'reboot'];

export function mulberry32(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const gauss = r => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const hex = d => Array.from(d, b => b.toString(16).toUpperCase().padStart(2, '0')).join('');

// spec: { duration, bus, streams: [{ id, period | meanInterval, sigma, counter: {byte, mod}, faults, payload }], errorBursts: [{ at, n, mask }] }
export function genLog(spec, seed = 1) {
  const r = mulberry32(seed);
  const bus = spec.bus ?? 'can0';
  const rows = [], truth = [];
  for (const s of spec.streams) {
    const key = `${bus} ${hexId(s.id, false)}`;
    const M = s.counter?.mod;
    const walk = Uint8Array.from({ length: 8 }, () => Math.floor(r() * 256));
    let c = M ? Math.floor(r() * M) : 0, frozen = 0;
    const emit = (t, i) => {
      if (t > spec.duration) return; // logger already stopped
      const data = new Uint8Array(8);
      if (s.payload) s.payload(t, data, r);
      else for (let b = 0; b < 8; b++) data[b] = walk[b] = clamp(walk[b] + Math.round(gauss(r) * 1.5), 0, 255);
      if (M === 16) data[s.counter.byte] = (data[s.counter.byte] & 0xf0) | c;
      else if (M) data[s.counter.byte] = c;
      rows.push([T0 + t, `(${(T0 + t).toFixed(6)}) ${bus} ${hexId(s.id, false)}#${hex(data)}`]);
      if (M) {
        if (frozen > 0) { if (--frozen === 0) c = (c + 1) % M; }
        else c = (c + 1) % M;
      }
    };
    if (!s.period) { // event-driven
      for (let t = r() * s.meanInterval, i = 0; t < spec.duration; t += -Math.log(1 - r()) * s.meanInterval) emit(t, i++);
      continue;
    }
    const p = s.period;
    if (s.sigma >= 0.1) truth.push({ type: 'jitter', key, t: null, period: p });
    const faults = [...(s.faults ?? [])].sort((a, b) => a.at - b.at);
    let fi = 0;
    for (let t = r() * p, i = 0; t < spec.duration; t += p) {
      const f = faults[fi];
      if (f && t >= f.at) {
        fi++;
        const type = !M && GAP_TYPES.includes(f.type) ? 'gap' : f.type;
        truth.push({ type, key, t: T0 + t, period: p });
        if (f.type === 'frames_lost') { if (M) c = (c + f.k) % M; t += (f.k - 1) * p; continue; }
        if (f.type === 'sender_stall') { t += (f.k - 1) * p; continue; }
        if (f.type === 'reboot') { t += f.dur + r() * p; c = 0; }
        if (f.type === 'stopped') break;
        if (f.type === 'stale_counter') { frozen = f.k; c = (c - 1 + M) % M; }
      }
      emit(t + clamp(gauss(r) * s.sigma, -0.45, 0.45) * p, i++);
    }
  }
  for (const b of spec.errorBursts ?? []) {
    truth.push({ type: 'error_burst', key: bus, t: T0 + b.at, period: 0 });
    for (let j = 0, t = b.at; j < b.n; j++, t += (r() * 0.02) / b.n) {
      rows.push([T0 + t, `(${(T0 + t).toFixed(6)}) ${bus} ${hexId(0x20000000 | b.mask, true)}#0000000000000000`]);
    }
  }
  rows.sort((a, b) => a[0] - b[0]);
  return { text: rows.map(x => x[1]).join('\n') + '\n', truth };
}

const pick = (r, a) => a[Math.floor(r() * a.length)];

export function randomScenario(seed, { clean = false } = {}) {
  const r = mulberry32(seed * 7919 + 13);
  const duration = 20 + r() * 40;
  const ids = new Set();
  while (ids.size < 5 + Math.floor(r() * 11)) ids.add(0x80 + Math.floor(r() * 0x77f));
  const streams = [...ids].map(id => {
    const cr = r();
    const counter = cr < 0.5 ? { byte: Math.floor(r() * 8), mod: 16 } : cr < 0.7 ? { byte: Math.floor(r() * 8), mod: 256 } : null;
    if (r() < 0.1) return { id, meanInterval: 0.2 + r() * 0.8, counter };
    const jitter = !clean && r() < 0.08;
    const s = { id, period: pick(r, [0.01, 0.02, 0.02, 0.05, 0.1, 0.1, 0.2]), sigma: jitter ? 0.15 + r() * 0.1 : 0.003 + r() * 0.017, counter, faults: [] };
    if (clean) return s;
    let at = 1 + r() * 4;
    for (let k = Math.floor(r() * 3); k > 0 && at < duration - 3; k--, at += 1.5 + r() * 10) {
      const type = pick(r, counter ? [...GAP_TYPES, 'stale_counter'] : GAP_TYPES);
      s.faults.push({ type, at, k: type === 'stale_counter' ? 3 + Math.floor(r() * 8) : 1 + Math.floor(r() * 8), dur: 0.2 + r() * 0.6 });
    }
    if (r() < 0.1 && at < duration - 3) s.faults.push({ type: 'stopped', at });
    return s;
  });
  const errorBursts = [];
  if (!clean) for (let k = Math.floor(r() * 3), at = 1 + r() * 5; k > 0 && at < duration - 1; k--, at += 1 + r() * 15) {
    errorBursts.push({ at, n: 3 + Math.floor(r() * 18), mask: pick(r, [0x88, 0x20, 0x40, 0x84]) });
  }
  return { duration, ...genLog({ duration, streams, errorBursts }, seed) };
}
