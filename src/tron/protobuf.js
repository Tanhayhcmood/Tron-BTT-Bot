'use strict';
/**
 * Minimal protobuf wire-format encoder/decoder (varint + length-delimited).
 * Only what TRON transactions need. proto3 semantics: zero/empty fields are omitted.
 */

function varint(value) {
  let v = BigInt(value);
  if (v < 0n) throw new Error('Negative varints are not supported');
  const out = [];
  while (v >= 0x80n) {
    out.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

const tag = (field, wire) => varint((BigInt(field) << 3n) | BigInt(wire));

function fieldVarint(field, value) {
  if (BigInt(value) === 0n) return Buffer.alloc(0);
  return Buffer.concat([tag(field, 0), varint(value)]);
}

function fieldBytes(field, buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (b.length === 0) return Buffer.alloc(0);
  return Buffer.concat([tag(field, 2), varint(b.length), b]);
}

/** Decode a message into [{ field, wire, value }]; varint -> BigInt, bytes -> Buffer. */
function decode(buf) {
  const out = [];
  let pos = 0;
  const readVarint = () => {
    let result = 0n;
    let shift = 0n;
    for (let i = 0; i < 10; i++) {
      if (pos >= buf.length) throw new Error('Truncated varint');
      const byte = buf[pos++];
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7n;
    }
    throw new Error('Varint too long');
  };
  while (pos < buf.length) {
    const key = readVarint();
    const wire = Number(key & 7n);
    const field = Number(key >> 3n);
    if (wire === 0) {
      out.push({ field, wire, value: readVarint() });
    } else if (wire === 2) {
      const len = Number(readVarint());
      if (len < 0 || pos + len > buf.length) throw new Error('Truncated length-delimited field');
      out.push({ field, wire, value: Buffer.from(buf.subarray(pos, pos + len)) });
      pos += len;
    } else if (wire === 1) {
      if (pos + 8 > buf.length) throw new Error('Truncated fixed64');
      out.push({ field, wire, value: Buffer.from(buf.subarray(pos, pos + 8)) });
      pos += 8;
    } else if (wire === 5) {
      if (pos + 4 > buf.length) throw new Error('Truncated fixed32');
      out.push({ field, wire, value: Buffer.from(buf.subarray(pos, pos + 4)) });
      pos += 4;
    } else {
      throw new Error(`Unsupported wire type ${wire}`);
    }
  }
  return out;
}

const first = (fields, num) => fields.find((f) => f.field === num);
const all = (fields, num) => fields.filter((f) => f.field === num);

module.exports = { varint, fieldVarint, fieldBytes, decode, first, all };
