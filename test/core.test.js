import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseCandump } from '../src/parse.js';
import { parseDbc, rawValue, decodeSignal, decodeFrame } from '../src/dbc.js';
import { triage } from '../src/triage.js';
import { genLog } from '../eval/gen.js';

test('parses candump -l, -ta, FD, remote and error frames', () => {
  const { frames, skipped } = parseCandump([
    '(1700000000.000100) can0 123#DEADBEEF',
    ' (1700000000.000200)  can1  1ABCDEF0   [2]  01 02',
    '(1700000000.000300) can0 456##1' + '00'.repeat(12),
    '(1700000000.000400) can0 7FF#R',
    '(1700000000.000500) can0 20000080#0000000000000000',
    'garbage line',
  ].join('\n'));
  assert.equal(skipped, 1);
  assert.deepEqual(frames.map(f => [f.bus, f.id, f.ext, f.err, f.data.length]), [
    ['can0', 0x123, false, false, 4],
    ['can1', 0x1abcdef0, true, false, 2],
    ['can0', 0x456, false, false, 12],
    ['can0', 0x7ff, false, false, 0],
    ['can0', 0x20000080, true, true, 8],
  ]);
});

test('decodes Intel and Motorola signals, mux, extended ids', () => {
  const db = parseDbc(`BO_ 2147483905 Ext: 8 ECU
 SG_ Mode M : 0|8@1+ (1,0) [0|255] "" ECU
 SG_ A m1 : 8|16@1- (0.1,0) [0|0] "" ECU
 SG_ B m2 : 7|16@0+ (1,0) [0|0] "" ECU
 SG_ C : 15|16@0+ (1,0) [0|0] "" ECU`);
  const m = db.messages.get(0x101);
  assert.equal(m.ext, true);
  const d = Uint8Array.from([0x01, 0x34, 0x12, 0, 0, 0, 0, 0]);
  assert.deepEqual(decodeFrame(m, d), { Mode: 1, A: 0x1234 * 0.1, C: 0x3412 });
  assert.equal(rawValue(Uint8Array.from([0x12, 0x34]), { start: 7, length: 16, littleEndian: false, signed: false }), 0x1234);
  assert.ok(Number.isNaN(decodeSignal(Uint8Array.from([1]), m.signals[1])));
});

test('decoder matches cantools on golden vectors', () => {
  const g = JSON.parse(readFileSync(new URL('../eval/golden/vectors.json', import.meta.url)));
  const db = parseDbc(g.dbc);
  for (const c of g.cases) {
    const sig = db.messages.get(c.id).signals[0];
    const data = Uint8Array.from(c.data.match(/../g), h => parseInt(h, 16));
    assert.equal(String(rawValue(data, sig)), c.raw, `${sig.name} ${JSON.stringify(sig)}`);
    assert.ok(Math.abs(decodeSignal(data, sig) - c.phys) <= 1e-9 * Math.max(1, Math.abs(c.phys)));
  }
});

test('rolling counter splits lost vs stalled vs reboot vs stale', () => {
  const s = (id, faults) => ({ id, period: 0.01, sigma: 0.01, counter: { byte: 0, mod: 16 }, faults });
  const { text } = genLog({ duration: 5, streams: [
    s(0x100, [{ type: 'frames_lost', at: 1, k: 3 }]),
    s(0x200, [{ type: 'sender_stall', at: 1, k: 3 }]),
    s(0x300, [{ type: 'reboot', at: 1, dur: 0.3 }]),
    s(0x400, [{ type: 'stale_counter', at: 1, k: 6 }]),
    s(0x500, [{ type: 'stopped', at: 4 }]),
    { id: 0x600, meanInterval: 0.3, counter: null },
  ] }, 3);
  const types = triage(parseCandump(text).frames).events.map(e => `${e.key.slice(5)} ${e.type}`);
  assert.deepEqual(types.sort(), ['100 frames_lost', '200 sender_stall', '300 reboot', '400 stale_counter', '500 stopped']);
});

test('clean log raises nothing', () => {
  const { text } = genLog({ duration: 10, streams: [0.01, 0.02, 0.1].map((period, i) => ({ id: 0x100 + i, period, sigma: 0.02, counter: i ? { byte: 3, mod: 256 } : null })) }, 5);
  assert.deepEqual(triage(parseCandump(text).frames).events, []);
});
