import { parseCandump } from './parse.js';
import { parseDbc, decodeSignal } from './dbc.js';
import { triage } from './triage.js';

const $ = s => document.querySelector(s);
const state = { frames: null, dbc: null, report: null, key: null, range: null, ev: null };
const esc = s => String(s).replace(/[&<>"]/g, c => `&${{ '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot' }[c]};`);
const dur = s => (s >= 1 ? `${s.toFixed(1)} s` : `${Math.round(s * 1000)} ms`);
const MAX_ROWS = 300;

// Plain-language headline + one-line cause for each finding.
function name(e) {
  const s = state.report.streams.find(x => x.key === e.key);
  return s?.name ?? (s ? `ID 0x${e.key.split(' ')[1]}` : e.key);
}
function headline(e) {
  const n = name(e);
  switch (e.type) {
    case 'frames_lost': return [`${n} lost ${e.missed} frame${e.missed > 1 ? 's' : ''}`, 'The node sent them; the logger missed them'];
    case 'sender_stall': return [`${n} stopped sending for ${dur(e.dur)}`, 'The node stalled: nothing was sent'];
    case 'reboot': return [`${n} rebooted`, e.counterOnly ? 'Counter restarted at 0' : `Silent ${dur(e.dur)}, then counter restarted at 0`];
    case 'gap': return [`${n} went quiet for ${dur(e.dur)}`, 'No rolling counter, so the cause is unknown'];
    case 'stopped': return [`${n} stopped`, `Silent for the last ${dur(e.dur)} of the log`];
    case 'late_start': return [`${n} started late`, `First frame ${dur(e.dur)} into the log`];
    case 'stale_counter': return [`${n} sent stale data`, `Timing normal, payload frozen for ${dur(e.dur)}`];
    case 'error_burst': return [`${e.n} bus error frame${e.n > 1 ? 's' : ''}`, `${e.classes.includes('bus-off') ? 'A node went bus-off. ' : ''}Check wiring, termination or bitrate`];
    case 'jitter': return [`${n} has erratic timing`, `Period varies by up to ${Math.round(e.jitter * 100)}%`];
    case 'bus_load': return [`Bus ${Math.round(e.peak * 100)}% busy`, 'Low-priority messages will be delayed'];
  }
  return [e.type, ''];
}
const SEV_RANK = { error: 0, warn: 1, info: 2 };

function setStatus(msg, bad = false) { $('#status').textContent = msg; $('#status').classList.toggle('bad', bad); }

async function loadLog(text, fileName) {
  setStatus(`Reading ${fileName}…`);
  await new Promise(requestAnimationFrame);
  const { frames, skipped } = parseCandump(text);
  if (!frames.length) return setStatus(`${fileName} has no candump frames. Expected lines like "(1700000000.000000) can0 123#DEADBEEF", the format candump -l writes.`, true);
  Object.assign(state, { frames, fileName, skipped, key: null, range: null });
  analyze();
}

function loadDbc(text, fileName) {
  state.dbc = parseDbc(text);
  state.dbcName = fileName;
  if (!state.dbc.messages.size) return setStatus(`${fileName} has no messages (BO_ lines).`, true);
  if (state.frames) analyze();
  else setStatus(`DBC loaded: ${state.dbc.messages.size} messages. Now drop a log.`);
}

function analyze() {
  const t = performance.now();
  state.report = triage(state.frames, { bitrate: +$('#bitrate').value, dbc: state.dbc });
  const r = state.report, ms = Math.round(performance.now() - t);
  setStatus('');
  $('#fileName').textContent = `${state.fileName}${state.dbc ? ` + ${state.dbcName}` : ''} · ${r.nFrames.toLocaleString()} frames · ${(r.t1 - r.t0).toFixed(1)} s · analyzed in ${ms} ms` +
    (state.skipped ? ` · ${state.skipped} unreadable lines skipped` : '');
  renderVerdict();
  renderList();
  renderStreams();
  $('#start').hidden = true;
  $('#results').hidden = false;
  const first = [...r.events].sort((a, b) => SEV_RANK[a.severity] - SEV_RANK[b.severity] || a.t - b.t)[0];
  first ? selectEvent(r.events.indexOf(first)) : selectStream(r.streams[0]?.key);
}

function renderVerdict() {
  const r = state.report, ev = r.events;
  if (!ev.length) {
    $('#verdict').innerHTML = `<span class="badge" style="background:var(--dot-green)">✓</span><div><div class="big">No problems found</div>
      <p>${r.streams.length} nodes, ${r.nFrames.toLocaleString()} frames. Timing, rolling counters and error frames all look normal.</p></div>`;
    return;
  }
  const nodes = new Set(ev.map(e => e.key)).size;
  const worst = [...ev].sort((a, b) => SEV_RANK[a.severity] - SEV_RANK[b.severity] || a.t - b.t)[0];
  const errs = ev.filter(e => e.severity === 'error').length;
  $('#verdict').innerHTML = `<span class="badge" style="background:var(${errs ? '--dot-red' : '--dot-orange'})">${ev.length}</span><div>
    <div class="big">${ev.length} problem${ev.length > 1 ? 's' : ''} on ${nodes} ${nodes > 1 ? 'nodes' : 'node'}</div>
    <p>Most serious: ${esc(headline(worst)[0])} at ${(worst.t - r.t0).toFixed(2)} s.</p></div>`;
}

function renderList() {
  const r = state.report;
  $('#list').innerHTML = r.events.slice(0, MAX_ROWS).map((e, i) => {
    const [t, c] = headline(e);
    return `<li data-i="${i}" tabindex="0"><span class="dot ${e.severity}"></span><span class="t">${esc(t)}</span><span class="time">${(e.t - r.t0).toFixed(2)} s</span><span class="c">${esc(c)}</span></li>`;
  }).join('') + (r.events.length > MAX_ROWS ? `<li class="c">${r.events.length - MAX_ROWS} more. Use Copy report for the full list.</li>` : '');
  $('#list').hidden = !r.events.length;
  $('.split').style.gridTemplateColumns = r.events.length ? '' : '1fr';
}

function renderStreams() {
  $('#streams tbody').innerHTML = state.report.streams.map(s => `<tr data-key="${esc(s.key)}">
    <td class="mono">${esc(s.key)}</td><td>${esc(s.name ?? '')}</td><td class="num">${s.n.toLocaleString()}</td>
    <td class="num">${s.periodic ? (s.period * 1000).toFixed(1) + ' ms' : 'event-driven'}</td>
    <td class="num">${s.jitter == null ? '' : (s.jitter * 100).toFixed(1) + '%'}</td>
    <td>${s.counter ? esc(s.counter.label) : '<span class="muted">none</span>'}</td><td class="num">${s.issues || ''}</td></tr>`).join('');
}

function selectEvent(i) {
  const r = state.report, e = r.events[i];
  for (const li of document.querySelectorAll('#list li')) li.classList.toggle('sel', +li.dataset.i === i);
  let key = e.key;
  if (!r.streams.some(s => s.key === key)) key = r.streams.filter(s => s.bus === e.key).sort((a, b) => b.n - a.n)[0]?.key; // bus-level finding
  const [t, c] = headline(e);
  showDetail(key, e, t, c, e.msg);
}

function selectStream(key) {
  if (!key) return;
  const s = state.report.streams.find(x => x.key === key);
  showDetail(key, null, s.name ?? key, s.periodic ? `Every ${(s.period * 1000).toFixed(1)} ms` : 'Event-driven', `${s.n.toLocaleString()} frames${s.counter ? `, rolling counter in ${s.counter.label}` : ', no rolling counter'}.`);
}

function showDetail(key, ev, title, cause, msg) {
  const r = state.report, s = r.streams.find(x => x.key === key);
  state.key = key;
  const zoom = ev && ev.type !== 'jitter';
  const pad = Math.max(20 * (s.period ?? 0.05), 0.5);
  state.range = zoom ? [Math.max(0, ev.t - r.t0 - pad), Math.min(r.t1 - r.t0, ev.t - r.t0 + (ev.dur ?? 0) + pad)] : null;
  $('#dTitle').textContent = title;
  $('#dCause').textContent = cause;
  $('#dMsg').textContent = msg;
  $('#fullRange').hidden = !state.range;
  const msgDef = state.dbc?.messages.get(s.id);
  $('#sigRow').hidden = !msgDef;
  if (msgDef) {
    $('#sigPick').innerHTML = msgDef.signals.map((g, i) => `<option value="${i}">${esc(g.name)}${g.unit ? ` (${esc(g.unit)})` : ''}</option>`).join('');
    $('#sigPick').value = Math.max(0, msgDef.signals.findIndex(g => !/count|cnt|alive|seq/i.test(g.name)));
  }
  draw();
}

function draw() {
  const r = state.report, s = r.streams.find(x => x.key === state.key);
  if (!s) return;
  const fr = s.frames, n = fr.length, x = new Float64Array(n), y = new Float64Array(n);
  for (let i = 0; i < n; i++) { x[i] = fr[i].t - r.t0; y[i] = i ? (fr[i].t - fr[i - 1].t) * 1000 : NaN; }
  const range = state.range ?? [0, r.t1 - r.t0 || 1];
  const marks = r.events.filter(e => e.key === s.key || e.key === s.bus).map(e => ({ t: e.t - r.t0, dur: e.dur ?? 0, sev: e.severity }));
  plot($('#plot'), { x, y, mode: 'points', range, marks, hline: s.period && s.period * 1000, unit: 'ms' });
  const msg = state.dbc?.messages.get(s.id);
  if (msg) {
    const sig = msg.signals[+$('#sigPick').value];
    const v = new Float64Array(n);
    for (let i = 0; i < n; i++) v[i] = sig.muxVal === null ? decodeSignal(fr[i].data, sig) : NaN;
    plot($('#sigPlot'), { x, y: v, mode: 'line', range, marks, unit: sig.unit });
  }
}

function ticks(a, b, n) {
  const raw = (b - a) / n, mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map(k => k * mag).find(v => v >= raw);
  const dp = Math.max(0, -Math.floor(Math.log10(step)));
  const out = [];
  for (let k = Math.ceil(a / step); k * step <= b + 1e-12; k++) out.push(+(k * step).toFixed(dp));
  return out;
}

function plot(cv, { x, y, mode, range, marks, hline, unit }) {
  const css = getComputedStyle(document.documentElement), col = k => css.getPropertyValue(k).trim();
  const dpr = devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight;
  cv.width = W * dpr; cv.height = H * dpr;
  const g = cv.getContext('2d');
  g.scale(dpr, dpr);
  const m = { l: 48, r: 8, t: 8, b: 24 }, [x0, x1] = range;
  let y0 = Infinity, y1 = -Infinity;
  for (let i = 0; i < x.length; i++) if (x[i] >= x0 && x[i] <= x1 && Number.isFinite(y[i])) { y0 = Math.min(y0, y[i]); y1 = Math.max(y1, y[i]); }
  if (hline) { y0 = Math.min(y0, hline); y1 = Math.max(y1, hline); }
  if (!Number.isFinite(y0)) { y0 = 0; y1 = 1; }
  if (y0 === y1) { y0 -= 1; y1 += 1; }
  const pad = (y1 - y0) * 0.08; y0 -= pad; y1 += pad;
  const X = v => m.l + ((v - x0) / (x1 - x0)) * (W - m.l - m.r), Y = v => H - m.b - ((v - y0) / (y1 - y0)) * (H - m.t - m.b);
  for (const mk of marks) {
    if (mk.t + mk.dur < x0 || mk.t > x1) continue;
    g.fillStyle = col(mk.sev === 'error' ? '--dot-red' : mk.sev === 'warn' ? '--dot-orange' : '--gray');
    g.globalAlpha = 0.18;
    g.fillRect(X(mk.t) - 1, m.t, Math.max(4, X(mk.t + mk.dur) - X(mk.t) + 2), H - m.t - m.b);
  }
  g.globalAlpha = 1;
  g.font = '12px -apple-system, system-ui, sans-serif';
  g.fillStyle = col('--muted'); g.strokeStyle = col('--grid'); g.lineWidth = 1;
  g.textAlign = 'right'; g.textBaseline = 'middle';
  for (const v of ticks(y0, y1, 4)) { g.beginPath(); g.moveTo(m.l, Y(v)); g.lineTo(W - m.r, Y(v)); g.stroke(); g.fillText(String(v), m.l - 8, Y(v)); }
  g.textAlign = 'center'; g.textBaseline = 'top';
  for (const v of ticks(x0, x1, Math.max(3, Math.floor(W / 110)))) g.fillText(`${v} s`, X(v), H - m.b + 6);
  if (unit) { g.textAlign = 'left'; g.fillText(unit, 2, m.t - 4); }
  if (hline) { g.setLineDash([4, 4]); g.strokeStyle = col('--gray'); g.beginPath(); g.moveTo(m.l, Y(hline)); g.lineTo(W - m.r, Y(hline)); g.stroke(); g.setLineDash([]); }
  g.save(); g.beginPath(); g.rect(m.l, m.t, W - m.l - m.r, H - m.t - m.b); g.clip();
  g.fillStyle = g.strokeStyle = col('--tint');
  if (mode === 'line') {
    g.lineWidth = 1.6; g.beginPath();
    let pen = false;
    for (let i = 0; i < x.length; i++) {
      if (x[i] < x0 || x[i] > x1 || !Number.isFinite(y[i])) { pen = false; continue; }
      pen ? g.lineTo(X(x[i]), Y(y[i])) : g.moveTo(X(x[i]), Y(y[i]));
      pen = true;
    }
    g.stroke();
  } else {
    for (let i = 0; i < x.length; i++) if (x[i] >= x0 && x[i] <= x1 && Number.isFinite(y[i])) { g.beginPath(); g.arc(X(x[i]), Y(y[i]), 1.6, 0, 7); g.fill(); }
  }
  g.restore();
}

function markdown() {
  const r = state.report;
  const lines = [`### can-triage: ${state.fileName}`, `${r.nFrames} frames, ${(r.t1 - r.t0).toFixed(1)} s, ${r.streams.length} nodes, ${r.events.length} problems`, '',
    '| t (s) | problem | detail |', '|---|---|---|'];
  for (const e of r.events) lines.push(`| ${(e.t - r.t0).toFixed(3)} | ${headline(e)[0]} | ${e.msg.replace(/\|/g, '\\|')} |`);
  return lines.join('\n');
}

// wiring
const readFile = (file, fn) => file.text().then(t => fn(t, file.name));
$('#logFile').addEventListener('change', e => e.target.files[0] && readFile(e.target.files[0], loadLog));
$('#dbcFile').addEventListener('change', e => e.target.files[0] && readFile(e.target.files[0], loadDbc));
$('#bitrate').addEventListener('change', () => state.frames && analyze());
$('#sigPick').addEventListener('change', draw);
$('#fullRange').addEventListener('click', () => { state.range = null; $('#fullRange').hidden = true; draw(); });
$('#again').addEventListener('click', () => { $('#results').hidden = true; $('#start').hidden = false; $('#logFile').value = ''; scrollTo(0, 0); });
$('#copy').addEventListener('click', async () => {
  await navigator.clipboard.writeText(markdown());
  $('#copy').textContent = 'Copied';
  setTimeout(() => ($('#copy').textContent = 'Copy report'), 1500);
});
const pick = e => { const li = e.target.closest('li[data-i]'); if (li) selectEvent(+li.dataset.i); };
$('#list').addEventListener('click', pick);
$('#list').addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(e); } });
$('#streams tbody').addEventListener('click', e => { const tr = e.target.closest('tr[data-key]'); if (tr) { selectStream(tr.dataset.key); $('#detail').scrollIntoView({ behavior: 'smooth' }); } });
for (const b of document.querySelectorAll('[data-example]')) {
  b.addEventListener('click', async () => {
    const ex = b.dataset.example;
    setStatus('Loading example…');
    const log = await fetch(`examples/${ex}.log`).then(r => r.text());
    if (ex === 'demo') { state.dbc = parseDbc(await fetch('examples/demo.dbc').then(r => r.text())); state.dbcName = 'demo.dbc'; }
    else state.dbc = null;
    loadLog(log, `${ex}.log`);
  });
}
const drop = $('#drop');
addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('over'); });
addEventListener('dragleave', () => drop.classList.remove('over'));
addEventListener('drop', e => {
  e.preventDefault();
  drop.classList.remove('over');
  const files = [...e.dataTransfer.files];
  const dbc = files.find(f => /\.dbc$/i.test(f.name)), log = files.find(f => !/\.dbc$/i.test(f.name));
  (dbc ? readFile(dbc, loadDbc) : Promise.resolve()).then(() => log && readFile(log, loadLog));
});
addEventListener('resize', () => state.key && draw());

fetch('eval/results.json').then(r => r.json()).then(e => {
  const p = x => `${(x * 100).toFixed(1)}%`;
  $('#evalFooter').innerHTML = `Tested on ${e.scenarios.fault} simulated logs with ${e.scenarios.injected_faults.toLocaleString()} injected faults: finds ${p(e.detection_recall)} of them,
    ${p(e.precision)} of findings are real, cause correct ${p(e.cause_accuracy)} of the time. <a href="https://github.com/jahnavi-yelamanchi/can-triage">Source and evals</a>.`;
}).catch(() => {});
