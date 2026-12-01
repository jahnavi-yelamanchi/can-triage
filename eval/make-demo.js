// Builds examples/demo.log + examples/demo.dbc: a 30 s capture from a mobile manipulator with one of each fault.
import { writeFileSync } from 'node:fs';
import { genLog } from './gen.js';

const i16 = (d, b, v) => { v = Math.round(v); d[b] = v & 255; d[b + 1] = (v >> 8) & 255; };
const u16 = i16;
const ctr = { byte: 0, mod: 16 };
const drive = phase => (t, d, r) => {
  const rpm = 600 * Math.sin((2 * Math.PI * t) / 8 + phase);
  i16(d, 2, (rpm + (r() - 0.5) * 4) / 0.1);
  i16(d, 4, (2 + Math.abs(rpm) / 120 + (r() - 0.5) * 0.3) / 0.01);
  d[6] = Math.round(35 + t * 0.6) + 40;
};
const joint = amp => (t, d, r) => { i16(d, 1, (amp * Math.sin(t / 2) + (r() - 0.5) * 0.05) / 0.01); i16(d, 3, (4 + 3 * Math.cos(t / 2) + (r() - 0.5)) / 0.01); };

const streams = [
  { id: 0x0a0, period: 0.02, sigma: 0.01, counter: ctr, payload: (t, d) => { d[1] = 0; } },
  { id: 0x101, period: 0.01, sigma: 0.01, counter: ctr, payload: drive(0), faults: [{ type: 'frames_lost', at: 6.2, k: 4 }] },
  { id: 0x102, period: 0.01, sigma: 0.01, counter: ctr, payload: drive(0.3), faults: [{ type: 'sender_stall', at: 11.5, k: 12 }] },
  { id: 0x201, period: 0.01, sigma: 0.008, counter: { byte: 7, mod: 256 }, payload: (t, d, r) => { i16(d, 0, (r() - 0.5) * 80); i16(d, 2, (r() - 0.5) * 80); i16(d, 4, 1000 + (r() - 0.5) * 60); } },
  { id: 0x310, period: 0.02, sigma: 0.01, counter: ctr, payload: joint(45), faults: [{ type: 'reboot', at: 15, dur: 0.45 }] },
  { id: 0x311, period: 0.02, sigma: 0.01, counter: ctr, payload: joint(30), faults: [{ type: 'stale_counter', at: 9, k: 25 }] },
  { id: 0x380, period: 0.01, sigma: 0.2, counter: { byte: 7, mod: 16 }, payload: (t, d, r) => { i16(d, 0, (-15 + 8 * Math.sin(t) + (r() - 0.5) * 2) / 0.1); } },
  { id: 0x400, period: 0.1, sigma: 0.005, counter: ctr, payload: (t, d, r) => { u16(d, 1, (48.2 - 0.02 * t) / 0.01); i16(d, 3, (-12 + (r() - 0.5) * 2) / 0.1); d[5] = 31; d[6] = Math.round((82 - 0.05 * t) / 0.5); } },
  { id: 0x450, period: 0.05, sigma: 0.01, counter: null, payload: (t, d) => { d[0] = t % 10 < 5 ? 0 : 100; u16(d, 1, (t % 10 < 5 ? 0 : 35) / 0.1); }, faults: [{ type: 'sender_stall', at: 18, k: 6 }, { type: 'stopped', at: 26 }] },
  { id: 0x600, meanInterval: 1.5, counter: null, payload: (t, d) => { u16(d, 0, 0x1000 + Math.floor(t)); } },
];

const { text, truth } = genLog({ duration: 30, streams, errorBursts: [{ at: 15.01, n: 12, mask: 0x88 }] }, 42);
writeFileSync(new URL('../examples/demo.log', import.meta.url), text);
console.log(truth.map(t => `${t.type} ${t.key} ${t.t === null ? '' : (t.t - 1700000000).toFixed(3)}`).join('\n'));

writeFileSync(new URL('../examples/demo.dbc', import.meta.url), `VERSION ""

NS_ :

BS_:

BU_: MAIN DRIVE_L DRIVE_R IMU ARM_J1 ARM_J2 FTS BMS GRIPPER

BO_ 160 Estop_Heartbeat: 8 MAIN
 SG_ RollingCounter : 0|4@1+ (1,0) [0|15] "" ARM_J1
 SG_ EstopState : 8|8@1+ (1,0) [0|1] "" ARM_J1

BO_ 257 DriveL_Status: 8 DRIVE_L
 SG_ RollingCounter : 0|4@1+ (1,0) [0|15] "" MAIN
 SG_ WheelSpeed : 16|16@1- (0.1,0) [-3276.8|3276.7] "rpm" MAIN
 SG_ MotorCurrent : 32|16@1- (0.01,0) [-327.68|327.67] "A" MAIN
 SG_ MotorTemp : 48|8@1+ (1,-40) [-40|215] "degC" MAIN

BO_ 258 DriveR_Status: 8 DRIVE_R
 SG_ RollingCounter : 0|4@1+ (1,0) [0|15] "" MAIN
 SG_ WheelSpeed : 16|16@1- (0.1,0) [-3276.8|3276.7] "rpm" MAIN
 SG_ MotorCurrent : 32|16@1- (0.01,0) [-327.68|327.67] "A" MAIN
 SG_ MotorTemp : 48|8@1+ (1,-40) [-40|215] "degC" MAIN

BO_ 513 IMU_Accel: 8 IMU
 SG_ AccelX : 0|16@1- (0.001,0) [-32.768|32.767] "g" MAIN
 SG_ AccelY : 16|16@1- (0.001,0) [-32.768|32.767] "g" MAIN
 SG_ AccelZ : 32|16@1- (0.001,0) [-32.768|32.767] "g" MAIN
 SG_ Seq : 56|8@1+ (1,0) [0|255] "" MAIN

BO_ 784 ArmJ1_Status: 8 ARM_J1
 SG_ RollingCounter : 0|4@1+ (1,0) [0|15] "" MAIN
 SG_ Position : 8|16@1- (0.01,0) [-327.68|327.67] "deg" MAIN
 SG_ Torque : 24|16@1- (0.01,0) [-327.68|327.67] "Nm" MAIN

BO_ 785 ArmJ2_Status: 8 ARM_J2
 SG_ RollingCounter : 0|4@1+ (1,0) [0|15] "" MAIN
 SG_ Position : 8|16@1- (0.01,0) [-327.68|327.67] "deg" MAIN
 SG_ Torque : 24|16@1- (0.01,0) [-327.68|327.67] "Nm" MAIN

BO_ 896 Tool_Force: 8 FTS
 SG_ Fz : 0|16@1- (0.1,0) [-3276.8|3276.7] "N" MAIN
 SG_ AliveCounter : 56|4@1+ (1,0) [0|15] "" MAIN

BO_ 1024 BMS_Pack: 8 BMS
 SG_ RollingCounter : 0|4@1+ (1,0) [0|15] "" MAIN
 SG_ PackVoltage : 8|16@1+ (0.01,0) [0|655.35] "V" MAIN
 SG_ PackCurrent : 24|16@1- (0.1,0) [-3276.8|3276.7] "A" MAIN
 SG_ CellTempMax : 47|8@0- (1,0) [-128|127] "degC" MAIN
 SG_ SoC : 48|8@1+ (0.5,0) [0|100] "%" MAIN

BO_ 1104 Gripper_Status: 8 GRIPPER
 SG_ Position : 0|8@1+ (1,0) [0|100] "%" MAIN
 SG_ Force : 8|16@1+ (0.1,0) [0|6553.5] "N" MAIN

BO_ 1536 Debug_Event: 8 MAIN
 SG_ Code : 0|16@1+ (1,0) [0|65535] "" ARM_J1
`);

// Same robot, nothing wrong: shows what a clean result looks like.
const healthy = genLog({ duration: 20, streams: streams.map(s => ({ ...s, faults: [], sigma: s.period ? Math.min(s.sigma, 0.02) : undefined })) }, 43);
writeFileSync(new URL('../examples/healthy.log', import.meta.url), healthy.text);
