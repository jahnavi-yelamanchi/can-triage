// Minimal DBC reader: messages, signals (Intel + Motorola), simple multiplexing.
const RE_BO = /^BO_\s+(\d+)\s+(\w+)\s*:\s*(\d+)\s+(\S+)/;
const RE_SG = /^\s*SG_\s+(\w+)\s*(M|m\d+M?)?\s*:\s*(\d+)\|(\d+)@([01])([+-])\s*\(\s*([^,]+),\s*([^)]+)\)\s*\[\s*([^|\]]*)\|([^\]]*)\]\s*"([^"]*)"/;

export function parseDbc(text) {
  const messages = new Map();
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    let m;
    if ((m = RE_BO.exec(line))) {
      const raw = Number(m[1]);
      const ext = raw >= 0x80000000;
      cur = { id: ext ? (raw & 0x1fffffff) >>> 0 : raw, ext, name: m[2], dlc: +m[3], sender: m[4], signals: [] };
      messages.set(cur.id, cur);
    } else if (cur && (m = RE_SG.exec(line))) {
      cur.signals.push({
        name: m[1],
        isMux: m[2] === 'M',
        muxVal: m[2] && m[2][0] === 'm' ? parseInt(m[2].slice(1)) : null,
        start: +m[3], length: +m[4],
        littleEndian: m[5] === '1', signed: m[6] === '-',
        factor: +m[7], offset: +m[8], min: +m[9], max: +m[10], unit: m[11],
      });
    } else if (/^\S/.test(line)) cur = null;
  }
  return { messages };
}

// Raw integer value of a signal. Number for <=52 bits, BigInt above. null if the frame is too short.
export function rawValue(data, sig) {
  const { start, length: len, littleEndian, signed } = sig;
  const big = len > 52;
  let v = big ? 0n : 0;
  for (let i = 0, p = start; i < len; i++) {
    const q = littleEndian ? start + len - 1 - i : p; // walk MSB -> LSB
    if (q >> 3 >= data.length) return null;
    const bit = (data[q >> 3] >> (q & 7)) & 1;
    v = big ? (v << 1n) | BigInt(bit) : v * 2 + bit;
    if (!littleEndian) p = (p & 7) === 0 ? p + 15 : p - 1; // Motorola sawtooth
  }
  if (signed) {
    if (big) { if ((v >> BigInt(len - 1)) & 1n) v -= 1n << BigInt(len); }
    else if (v >= 2 ** (len - 1)) v -= 2 ** len;
  }
  return v;
}

export function decodeSignal(data, sig) {
  const r = rawValue(data, sig);
  return r === null ? NaN : Number(r) * sig.factor + sig.offset;
}

export function decodeFrame(msg, data) {
  const mux = msg.signals.find(s => s.isMux);
  const sel = mux ? rawValue(data, mux) : null;
  const out = {};
  for (const s of msg.signals) if (s.muxVal === null || s.muxVal === sel) out[s.name] = decodeSignal(data, s);
  return out;
}
