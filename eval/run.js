// Eval: fault-injection detection/classification, clean-log false alarms,
// DBC decoding vs cantools golden vectors, and throughput. Exits 1 if a gate fails.
import { readFileSync, writeFileSync } from 'node:fs';
import { parseCandump } from '../src/parse.js';
import { parseDbc, rawValue, decodeSignal } from '../src/dbc.js';
import { triage } from '../src/triage.js';
import { randomScenario, genLog } from './gen.js';

const N_FAULT = +(process.env.N ?? 300), N_CLEAN = 100;
const GATES = { detection_recall: 0.95, precision: 0.95, cause_accuracy: 0.95, clean_false_alarms_per_min: 0.05, decode_agreement: 1 };
const FAMILY = t => (['frames_lost', 'sender_stall', 'reboot', 'gap'].includes(t) ? 'gap' : t);

function match(truth, events) {
  const used = new Set(), matches = [], missed = [];
  for (const g of truth) {
    let best = -1, bd = Infinity;
    const tol = Math.max(2 * g.period, 0.05);
    events.forEach((e, j) => {
      if (used.has(j) || e.key !== g.key || FAMILY(e.type) !== FAMILY(g.type)) return;
      const d = g.t === null ? 0 : Math.abs(e.t - g.t);
      if (d <= tol && d < bd) { bd = d; best = j; }
    });
    if (best < 0) missed.push(g);
    else { used.add(best); matches.push([g, events[best]]); }
  }
  return { matches, missed, fps: events.filter((_, j) => !used.has(j)) };
}

const run = (text, opts) => triage(parseCandump(text).frames, opts);

// 1) fault injection
const perType = {}, confusion = {}, fpTypes = {};
let nMatch = 0, nFp = 0, nTruth = 0, causeN = 0, causeOk = 0;
for (let seed = 1; seed <= N_FAULT; seed++) {
  const sc = randomScenario(seed);
  const { matches, missed, fps } = match(sc.truth, run(sc.text).events);
  nTruth += sc.truth.length; nMatch += matches.length; nFp += fps.length;
  for (const g of sc.truth) (perType[g.type] ??= { n: 0, detected: 0, correct: 0 }).n++;
  for (const [g, e] of matches) {
    perType[g.type].detected++;
    if (e.type === g.type) perType[g.type].correct++;
    if (FAMILY(g.type) === 'gap') {
      (confusion[g.type] ??= {})[e.type] = (confusion[g.type][e.type] ?? 0) + 1;
      if (g.type !== 'gap') { causeN++; if (e.type === g.type) causeOk++; }
    }
  }
  for (const g of missed) if (process.env.VERBOSE) console.log('MISS', seed, g);
  for (const e of fps) { fpTypes[e.type] = (fpTypes[e.type] ?? 0) + 1; if (process.env.VERBOSE) console.log('FP', seed, e.type, e.key, e.msg); }
}

// 2) clean logs: every finding is a false alarm
let cleanFp = 0, cleanMin = 0;
for (let seed = 1; seed <= N_CLEAN; seed++) {
  const sc = randomScenario(100000 + seed, { clean: true });
  cleanMin += sc.duration / 60;
  cleanFp += run(sc.text).events.length;
}

// 3) decoder vs cantools
const golden = JSON.parse(readFileSync(new URL('./golden/vectors.json', import.meta.url)));
const db = parseDbc(golden.dbc);
let decOk = 0;
for (const c of golden.cases) {
  const sig = db.messages.get(c.id).signals[0];
  const data = Uint8Array.from(c.data.match(/../g), h => parseInt(h, 16));
  const phys = decodeSignal(data, sig);
  if (String(rawValue(data, sig)) === c.raw && Math.abs(phys - c.phys) <= 1e-9 * Math.max(1, Math.abs(c.phys))) decOk++;
}

// 4) throughput: 20 streams x 10 ms x 500 s = 1M frames
const big = genLog({ duration: 500, streams: Array.from({ length: 20 }, (_, i) => ({ id: 0x100 + i, period: 0.01, sigma: 0.01, counter: { byte: 0, mod: 16 } })) }, 99).text;
let t = performance.now();
const { frames } = parseCandump(big);
const parseMs = performance.now() - t;
t = performance.now();
triage(frames);
const triageMs = performance.now() - t;

const pct = x => +(100 * x).toFixed(2);
const results = {
  scenarios: { fault: N_FAULT, clean: N_CLEAN, injected_faults: nTruth },
  detection_recall: nMatch / nTruth,
  precision: nMatch / (nMatch + nFp),
  cause_accuracy: causeOk / causeN,
  clean_false_alarms_per_min: cleanFp / cleanMin,
  decode_agreement: decOk / golden.cases.length,
  decode_vectors: golden.cases.length,
  per_type: Object.fromEntries(Object.entries(perType).map(([k, v]) => [k, { n: v.n, recall: pct(v.detected / v.n), exact_type: pct(v.correct / v.n) }])),
  confusion, false_positive_types: fpTypes,
  throughput: { frames: frames.length, parse_ms: Math.round(parseMs), triage_ms: Math.round(triageMs) },
  node: process.version,
};

console.log(JSON.stringify(results, null, 2));
const failed = Object.entries(GATES).filter(([k, g]) => (k.startsWith('clean') ? results[k] > g : results[k] < g));
for (const [k, g] of failed) console.error(`GATE FAIL ${k}: ${results[k]} vs ${g}`);
if (!process.env.N) writeFileSync(new URL('./results.json', import.meta.url), JSON.stringify(results, null, 2) + '\n');
process.exit(failed.length ? 1 : 0);
