// candump log parser. Accepts `candump -l` files ("(ts) can0 123#DEADBEEF")
// and `candump -ta` console output ("(ts)  can0  123   [4]  DE AD BE EF").
export const ERR_FLAG = 0x20000000;

const RE_L = /^\s*\((\d+(?:\.\d+)?)\)\s+(\S+)\s+([0-9A-Fa-f]{1,8})#(#[0-9A-Fa-f])?(R\d*|[0-9A-Fa-f.]*)\s*$/;
const RE_TA = /^\s*\((\d+(?:\.\d+)?)\)\s+(\S+)\s+([0-9A-Fa-f]{1,8})\s+\[(\d+)\]\s*(remote request|(?:[0-9A-Fa-f]{2}\s*)*)\s*$/;

function hexBytes(s) {
  s = s.replace(/[\s.]/g, '');
  const out = new Uint8Array(s.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.substr(i * 2, 2), 16);
  return out;
}

function frame(ts, bus, idStr, data) {
  const raw = parseInt(idStr, 16);
  const ext = idStr.length > 3;
  const err = ext && (raw & ERR_FLAG) !== 0;
  return { t: +ts, bus, id: err ? raw : raw & 0x1fffffff, ext, err, data };
}

export function parseCandump(text) {
  const frames = [];
  let skipped = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let m = RE_L.exec(line);
    if (m) {
      const data = m[5][0] === 'R' ? new Uint8Array(0) : hexBytes(m[5]);
      frames.push(frame(m[1], m[2], m[3], data));
      continue;
    }
    m = RE_TA.exec(line);
    if (m) {
      frames.push(frame(m[1], m[2], m[3], m[5] === 'remote request' ? new Uint8Array(0) : hexBytes(m[5])));
      continue;
    }
    skipped++;
  }
  return { frames, skipped };
}
