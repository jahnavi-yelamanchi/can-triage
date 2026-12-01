import { parseCandump } from './parse.js';
import { parseDbc, decodeSignal } from './dbc.js';
import { triage } from './triage.js';

const $ = s => document.querySelector(s);
const state = { frames: null, dbc: null, report: null, key: null, range: null };
const LABEL = { frames_lost: 'Frames lost', sender_stall: 'Sender stalled', reboot: 'Node reboot', gap: 'Gap',
  stopped: 'Stopped', late_start: 'Late start', stale_counter: 'Stale data', error_burst: 'Error frames',
  jitter: 'Jitter', bus_load: 'Bus load' };
const MAX_ROWS = 500;
const esc = s => String(s).replace(/[&<>"]/g, c => `&${{ '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot' }[c]};`);
const rel = t => (t - state.report.t0).toFixed(3);

function setStatus(msg, bad = false) { $('#status').textContent = msg; $('#status').classList.toggle('bad', bad); }

async function loadLog(text, name) {
  setStatus(`Parsing ${name}…`);
  await new Promise(requestAnimationFrame);
  const { frames, skipped } = parseCandump(text);
  if (!frames.length) return setStatus(`No candump frames found in ${name}. Expected lines like "(1700000000.000000) can0 123#DEADBEEF" (candump -l).`, true);
  Object.assign(state, { frames, name, skipped, key: null, range: null });
  analyze();
}

function loadDbc(text, name) {
  state.dbc = parseDbc(text);
  state.dbcName = name;
  if (!state.dbc.messages.size) return setStatus(`No BO_ messages found in ${name}.`, true);
  if (state.frames) analyze();
  else setStatus(`Loaded ${name} (${state.dbc.messages.size} messages). Now drop a log.`);
}

function analyze() {
  const t = performance.now();
  state.report = triage(state.frames, { bitrate: +$('#bitrate').value, dbc: state.dbc });
  const r = state.report;
  setStatus(`${state.name}: ${r.nFrames.toLocaleString()} frames analyzed in ${Math.round(performance.now() - t)} ms` +
    (state.skipped ? `, ${state.skipped} unparsed line(s) skipped` : '') + (state.dbc ? ` · DBC: ${state.dbcName}` : ''));
  renderSummary();
  renderFindings();
  renderStreams();
  const first = r.events.find(e => r.streams.some(s => s.key === e.key));
  select(state.key && r.streams.some(s => s.key === state.key) ? state.key : first?.key ?? r.streams[0]?.key, first);
  for (const id of ['#summary', '#findings', '#streams', '#detail']) $(id).hidden = false;
}

function renderSummary() {
  const r = state.report;
  const sev = k => r.events.filter(e => e.severity === k).length;
  const loads = Object.entries(r.busLoad).map(([b, l]) => `<div class="card"><b>${(l.peak * 100).toFixed(0)}%</b><small>${esc(b)} peak load · ${(l.mean * 100).toFixed(0)}% mean</small></div>`);
  $('#summary').innerHTML = [
    `<div class="card"><b>${r.nFrames.toLocaleString()}</b><small>frames · ${(r.t1 - r.t0).toFixed(1)} s</small></div>`,
    `<div class="card"><b>${r.streams.length}</b><small>streams (bus + ID)</small></div>`,
    `<div class="card"><b style="color:var(--err)">${sev('error')}</b><small>errors</small></div>`,
    `<div class="card"><b style="color:var(--warn)">${sev('warn')}</b><small>warnings</small></div>`,
    ...loads,
  ].join('');
}

function streamLabel(key) {
  const s = state.report.streams.find(x => x.key === key);
  return s?.name ? `${esc(key)} <span class="muted">${esc(s.name)}</span>` : esc(key);
}

function renderFindings() {
  const ev = state.report.events;
  const rows = ev.slice(0, MAX_ROWS).map((e, i) => `<tr data-i="${i}"><td class="mono">${rel(e.t)} s</td>
    <td><span class="tag ${e.severity}">${LABEL[e.type]}</span></td><td class="mono">${streamLabel(e.key)}</td><td>${esc(e.msg)}</td></tr>`);
  if (!ev.length) rows.push('<tr><td colspan="4"><span class="tag ok">Clean</span> No dropouts, stalls, reboots, stale counters or error frames found.</td></tr>');
  if (ev.length > MAX_ROWS) rows.push(`<tr><td colspan="4" class="muted">${ev.length - MAX_ROWS} more not shown. Use Copy as Markdown for the full list.</td></tr>`);
  $('#findings tbody').innerHTML = rows.join('');
}

function renderStreams() {
  $('#streams tbody').innerHTML = state.report.streams.map(s => `<tr data-key="${esc(s.key)}">
    <td class="mono">${esc(s.key)}</td><td>${esc(s.name ?? '')}</td><td class="num">${s.n.toLocaleString()}</td>
    <td class="num">${s.periodic ? (s.period * 1000).toFixed(1) + ' ms' : '<span class="muted">event-driven</span>'}</td>
    <td class="num">${s.jitter == null ? '' : (s.jitter * 100).toFixed(1) + '%'}</td>
    <td>${s.counter ? `${esc(s.counter.label)} <span class="muted">mod ${s.counter.mod}</span>` : '<span class="muted">none</span>'}</td>
    <td class="num">${s.issues ? `<span class="tag ${state.report.events.some(e => e.key === s.key && e.severity === 'error') ? 'error' : 'warn'}">${s.issues}</span>` : ''}</td></tr>`).join('');
}

function select(key, ev) {
  if (!key) return;
  const r = state.report, s = r.streams.find(x => x.key === key);
  if (!s) { // bus-level event (error burst / load): show the busiest stream on that bus around it
    const on = r.streams.filter(x => x.bus === key).sort((a, b) => b.n - a.n)[0];
    if (on) select(on.key, ev);
    return;
  }
  state.key = key;
  const zoom = ev && ev.type !== 'jitter';
  const pad = Math.max(20 * (s.period ?? 0.05), 0.5);
  state.range = zoom ? [Math.max(0, ev.t - r.t0 - pad), Math.min(r.t1 - r.t0, ev.t - r.t0 + (ev.dur ?? 0) + pad)] : null;
  $('#detailTitle').innerHTML = streamLabel(key);
  $('#detailSub').textContent = [`${s.n.toLocaleString()} frames`,
    s.periodic ? `period ${(s.period * 1000).toFixed(2)} ms, jitter p99 ${(s.jitter * 100).toFixed(1)}%` : 'event-driven',
    s.counter ? `counter: ${s.counter.label}` : 'no rolling counter'].join(' · ');
  $('#fullRange').hidden = !state.range;
  for (const tr of document.querySelectorAll('#streams tbody tr')) tr.classList.toggle('sel', tr.dataset.key === key);
  const msg = state.dbc?.messages.get(s.id);
  $('#sigRow').hidden = $('#sigPlot').hidden = !msg;
  if (msg) {
    $('#sigPick').innerHTML = msg.signals.map((g, i) => `<option value="${i}">${esc(g.name)}${g.unit ? ` [${esc(g.unit)}]` : ''}</option>`).join('');
    $('#sigPick').value = Math.max(0, msg.signals.findIndex(g => !/count|cnt|alive|seq/i.test(g.name)));
  }
  drawDetail();
}

function drawDetail() {
  const r = state.report, s = r.streams.find(x => x.key === state.key);
  const fr = s.frames, n = fr.length;
  const x = new Float64Array(n), y = new Float64Array(n);
  for (let i = 0; i < n; i++) { x[i] = fr[i].t - r.t0; y[i] = i ? (fr[i].t - fr[i - 1].t) * 1000 : NaN; }
  const range = state.range ?? [0, r.t1 - r.t0 || 1];
  const marks = r.events.filter(e => e.key === s.key || e.key === s.bus).map(e => ({ t: e.t - r.t0, dur: e.dur ?? 0, sev: e.severity, bus: e.key === s.bus }));
  plot($('#plot'), { x, y, mode: 'points', range, marks, hline: s.period && s.period * 1000, label: 'time between frames (ms)' });
  const msg = state.dbc?.messages.get(s.id);
  if (msg) {
    const sig = msg.signals[+$('#sigPick').value];
    const v = new Float64Array(n);
    for (let i = 0; i < n; i++) v[i] = sig.muxVal === null ? decodeSignal(fr[i].data, sig) : NaN;
    plot($('#sigPlot'), { x, y: v, mode: 'line', range, marks, label: `${sig.name}${sig.unit ? ` (${sig.unit})` : ''}` });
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

function plot(cv, { x, y, mode, range, marks, hline, label }) {
  const css = getComputedStyle(document.documentElement), col = k => css.getPropertyValue(k).trim();
  const dpr = devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight;
  cv.width = W * dpr; cv.height = H * dpr;
  const g = cv.getContext('2d');
  g.scale(dpr, dpr);
  const m = { l: 58, r: 14, t: 22, b: 26 };
  const [x0, x1] = range;
  let y0 = Infinity, y1 = -Infinity;
  for (let i = 0; i < x.length; i++) if (x[i] >= x0 && x[i] <= x1 && Number.isFinite(y[i])) { y0 = Math.min(y0, y[i]); y1 = Math.max(y1, y[i]); }
  if (hline) { y0 = Math.min(y0, hline); y1 = Math.max(y1, hline); }
  if (!Number.isFinite(y0)) { y0 = 0; y1 = 1; }
  if (y0 === y1) { y0 -= 1; y1 += 1; }
  const pad = (y1 - y0) * 0.08; y0 -= pad; y1 += pad;
  const X = v => m.l + ((v - x0) / (x1 - x0)) * (W - m.l - m.r);
  const Y = v => H - m.b - ((v - y0) / (y1 - y0)) * (H - m.t - m.b);
  g.font = '11px ui-monospace, Menlo, monospace';
  g.lineWidth = 1;
  for (const mk of marks) {
    if (mk.t + mk.dur < x0 || mk.t > x1) continue;
    g.fillStyle = col(mk.sev === 'error' ? '--err' : mk.sev === 'warn' ? '--warn' : '--info');
    g.globalAlpha = mk.bus ? 0.12 : 0.22;
    g.fillRect(X(mk.t) - 1, m.t, Math.max(3, X(mk.t + mk.dur) - X(mk.t) + 2), H - m.t - m.b);
  }
  g.globalAlpha = 1;
  g.fillStyle = col('--muted'); g.strokeStyle = col('--grid');
  g.textAlign = 'right'; g.textBaseline = 'middle';
  for (const v of ticks(y0, y1, 4)) { g.beginPath(); g.moveTo(m.l, Y(v)); g.lineTo(W - m.r, Y(v)); g.stroke(); g.fillText(String(v), m.l - 6, Y(v)); }
  g.textAlign = 'center'; g.textBaseline = 'top';
  for (const v of ticks(x0, x1, Math.max(3, Math.floor(W / 110)))) g.fillText(`${v}s`, X(v), H - m.b + 6);
  g.textAlign = 'left'; g.fillText(label, m.l, 5);
  if (hline) {
    g.setLineDash([4, 4]); g.strokeStyle = col('--muted');
    g.beginPath(); g.moveTo(m.l, Y(hline)); g.lineTo(W - m.r, Y(hline)); g.stroke(); g.setLineDash([]);
  }
  g.save();
  g.beginPath(); g.rect(m.l, m.t, W - m.l - m.r, H - m.t - m.b); g.clip();
  g.fillStyle = g.strokeStyle = col('--pt');
  if (mode === 'line') {
    g.lineWidth = 1.5; g.beginPath();
    let pen = false;
    for (let i = 0; i < x.length; i++) {
      if (x[i] < x0 || x[i] > x1 || !Number.isFinite(y[i])) { pen = false; continue; }
      pen ? g.lineTo(X(x[i]), Y(y[i])) : g.moveTo(X(x[i]), Y(y[i]));
      pen = true;
    }
    g.stroke();
  } else {
    for (let i = 0; i < x.length; i++) if (x[i] >= x0 && x[i] <= x1 && Number.isFinite(y[i])) g.fillRect(X(x[i]) - 1, Y(y[i]) - 1, 2.5, 2.5);
  }
  g.restore();
}

function markdown() {
  const r = state.report;
  const lines = [`### can-triage: ${state.name}`, `${r.nFrames} frames, ${(r.t1 - r.t0).toFixed(1)} s, ${r.streams.length} streams, ${r.events.length} findings`, '',
    '| t (s) | finding | stream | detail |', '|---|---|---|---|'];
  for (const e of r.events) {
    const s = r.streams.find(x => x.key === e.key);
    lines.push(`| ${rel(e.t)} | ${LABEL[e.type]} | ${e.key}${s?.name ? ` ${s.name}` : ''} | ${e.msg.replace(/\|/g, '\\|')} |`);
  }
  return lines.join('\n');
}

// wiring
const readFile = (file, fn) => file.text().then(t => fn(t, file.name));
$('#logFile').addEventListener('change', e => e.target.files[0] && readFile(e.target.files[0], loadLog));
$('#dbcFile').addEventListener('change', e => e.target.files[0] && readFile(e.target.files[0], loadDbc));
$('#bitrate').addEventListener('change', () => state.frames && analyze());
$('#sigPick').addEventListener('change', drawDetail);
$('#fullRange').addEventListener('click', () => { state.range = null; $('#fullRange').hidden = true; drawDetail(); });
$('#copy').addEventListener('click', async () => {
  await navigator.clipboard.writeText(markdown());
  $('#copy').textContent = 'Copied';
  setTimeout(() => ($('#copy').textContent = 'Copy as Markdown'), 1500);
});
$('#findings tbody').addEventListener('click', e => {
  const tr = e.target.closest('tr[data-i]');
  if (tr) { const ev = state.report.events[+tr.dataset.i]; select(ev.key, ev); $('#detail').scrollIntoView({ behavior: 'smooth' }); }
});
$('#streams tbody').addEventListener('click', e => {
  const tr = e.target.closest('tr[data-key]');
  if (tr) { select(tr.dataset.key); $('#detail').scrollIntoView({ behavior: 'smooth' }); }
});
$('#demo').addEventListener('click', async () => {
  setStatus('Loading demo…');
  const [log, dbc] = await Promise.all(['examples/demo.log', 'examples/demo.dbc'].map(u => fetch(u).then(r => r.text())));
  state.dbc = parseDbc(dbc); state.dbcName = 'demo.dbc';
  loadLog(log, 'demo.log (mobile manipulator, 30 s)');
});
addEventListener('dragover', e => { e.preventDefault(); $('#drop').classList.add('over'); });
addEventListener('dragleave', () => $('#drop').classList.remove('over'));
addEventListener('drop', e => {
  e.preventDefault();
  $('#drop').classList.remove('over');
  for (const f of e.dataTransfer.files) readFile(f, /\.dbc$/i.test(f.name) ? loadDbc : loadLog);
});
addEventListener('resize', () => state.key && drawDetail());

fetch('eval/results.json').then(r => r.json()).then(e => {
  const p = x => `${(x * 100).toFixed(1)}%`;
  $('#evalFooter').innerHTML = `Eval on ${e.scenarios.fault} synthetic logs with ${e.scenarios.injected_faults.toLocaleString()} injected faults:
    detection recall ${p(e.detection_recall)}, precision ${p(e.precision)}, root-cause accuracy ${p(e.cause_accuracy)};
    ${e.clean_false_alarms_per_min.toFixed(2)} false alarms/min on ${e.scenarios.clean} clean logs; DBC decoding matches cantools on
    ${Math.round(e.decode_agreement * e.decode_vectors)}/${e.decode_vectors} vectors. <a href="eval/results.json">Raw results</a>.`;
}).catch(() => {});
