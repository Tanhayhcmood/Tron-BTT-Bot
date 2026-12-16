'use strict';
/**
 * Base58 / Base58Check (Bitcoin alphabet, as used by TRON addresses).
 * Pure JS + node:crypto, no third-party code.
 */
const crypto = require('crypto');

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const INDEX = new Map([...ALPHABET].map((c, i) => [c, BigInt(i)]));

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest();

function encode(buf) {
  let n = 0n;
  for (const b of buf) n = (n << 8n) | BigInt(b);
  let out = '';
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of buf) {
    if (b === 0) out = '1' + out;
    else break;
  }
  return out;
}

function decode(str) {
  if (typeof str !== 'string' || str.length === 0) throw new Error('Invalid base58 string');
  let n = 0n;
  for (const c of str) {
    const v = INDEX.get(c);
    if (v === undefined) throw new Error('Invalid base58 character');
    n = n * 58n + v;
  }
  const bytes = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  let zeros = 0;
  for (const c of str) {
    if (c === '1') zeros++;
    else break;
  }
  return Buffer.from([...new Array(zeros).fill(0), ...bytes]);
}

function encodeCheck(payload) {
  const checksum = sha256(sha256(payload)).subarray(0, 4);
  return encode(Buffer.concat([payload, checksum]));
}

function decodeCheck(str) {
  const raw = decode(str);
  if (raw.length < 5) throw new Error('Base58Check payload too short');
  const payload = raw.subarray(0, raw.length - 4);
  const checksum = raw.subarray(raw.length - 4);
  const expected = sha256(sha256(payload)).subarray(0, 4);
  if (!crypto.timingSafeEqual(checksum, expected)) throw new Error('Invalid base58 checksum');
  return Buffer.from(payload);
}

module.exports = { encode, decode, encodeCheck, decodeCheck, sha256 };
