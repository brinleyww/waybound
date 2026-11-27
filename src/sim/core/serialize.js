// State <-> JSON text, typed-array aware. Typed arrays become
//   { "$ta": "Float32Array", "n": <length>, "d": "<base64>", "rle": 1? }
// where rle marks byte-level run-length coding ([count 1..255, value] pairs), chosen automatically
// when it shrinks the payload (zero-heavy grids shrink ~100x, which keeps saving fast).
// Little-endian byte order is assumed (every supported platform).
// This is the low-level codec; save headers, versioning and migration live in sim/company.

const TYPES = {
  Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array,
};

function bytesToBase64(bytes) {
  let bin = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + CH, bytes.length)));
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function rleEncode(bytes) {
  // Worst case 2x; bail out early when it is clearly not paying off.
  const limit = (bytes.length * 0.7) | 0;
  const out = new Uint8Array(limit + 2);
  let o = 0, i = 0;
  const n = bytes.length;
  while (i < n) {
    const v = bytes[i];
    let run = 1;
    while (run < 255 && i + run < n && bytes[i + run] === v) run++;
    if (o + 2 > limit) return null;
    out[o++] = run; out[o++] = v;
    i += run;
  }
  return out.subarray(0, o);
}

function rleDecode(src, byteLength) {
  const out = new Uint8Array(byteLength);
  let o = 0;
  for (let i = 0; i + 1 < src.length; i += 2) {
    const run = src[i], v = src[i + 1];
    if (v !== 0) out.fill(v, o, o + run);
    o += run;
  }
  return out;
}

/** @param {ArrayBufferView} arr @returns {{$ta:string,n:number,d:string,rle?:number}} */
export function encodeTyped(arr) {
  const name = arr.constructor.name;
  if (!TYPES[name]) throw new Error('encodeTyped: unsupported array type ' + name);
  const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
  const packed = bytes.length >= 64 ? rleEncode(bytes) : null;
  return packed
    ? { $ta: name, n: arr.length, rle: 1, d: bytesToBase64(packed) }
    : { $ta: name, n: arr.length, d: bytesToBase64(bytes) };
}

/** @param {{$ta:string,n:number,d:string,rle?:number}} obj */
export function decodeTyped(obj) {
  const Ctor = TYPES[obj.$ta];
  if (!Ctor) throw new Error('decodeTyped: unknown array type ' + obj.$ta);
  const byteLength = obj.n * Ctor.BYTES_PER_ELEMENT;
  let bytes = base64ToBytes(obj.d);
  if (obj.rle) bytes = rleDecode(bytes, byteLength);
  if (bytes.length !== byteLength) throw new Error('decodeTyped: length mismatch for ' + obj.$ta);
  // Copy into a fresh, aligned buffer.
  const out = new Ctor(obj.n);
  new Uint8Array(out.buffer).set(bytes);
  return out;
}

let strictMode = false;
function replacer(key, value) {
  if (ArrayBuffer.isView(value)) return encodeTyped(value);
  if (typeof value === 'number' && !Number.isFinite(value)) {
    if (strictMode) throw new Error('encodeState: non-finite number in state (key "' + key + '")');
    return 0;
  }
  return value;
}

function reviver(_key, value) {
  return value !== null && typeof value === 'object' && typeof value.$ta === 'string' ? decodeTyped(value) : value;
}

/**
 * Serialise any state-like object (plain data + typed arrays) to JSON text.
 * NaN/Infinity are forbidden by the state contract: with strict = true they throw (use this in
 * tests), otherwise they are written as 0 so a stray value can never make a save unreadable.
 * @param {object} state @param {boolean} [strict=false] @returns {string}
 */
export function encodeState(state, strict = false) {
  strictMode = strict;
  try { return JSON.stringify(state, replacer); } finally { strictMode = false; }
}

/** Inverse of encodeState. @param {string} text @returns {object} */
export function decodeState(text) { return JSON.parse(text, reviver); }

/** Deep copy through the codec (tests, snapshots). */
export function cloneState(state) { return decodeState(encodeState(state)); }

/**
 * Cheap structural fingerprint of a state for determinism tests: FNV-1a over the encoded text.
 * @param {object} state @returns {number} uint32
 */
export function stateHash(state) {
  const text = encodeState(state);
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}
