'use strict';
/**
 * TRON address helpers.
 *   base58 form : T... (34 chars)
 *   hex form    : 41 + 20-byte account id (21 bytes)
 */
const { encodeCheck, decodeCheck } = require('./base58');

const TRON_PREFIX = 0x41;

function isValidAddress(addr) {
  try {
    toBytes(addr);
    return true;
  } catch (_) {
    return false;
  }
}

/** base58 (T...) or 42-char hex (41...) -> 21-byte Buffer */
function toBytes(addr) {
  if (typeof addr !== 'string') throw new Error('Address must be a string');
  let bytes;
  if (/^41[0-9a-fA-F]{40}$/.test(addr)) {
    bytes = Buffer.from(addr, 'hex');
  } else if (/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(addr)) {
    bytes = decodeCheck(addr);
  } else {
    throw new Error('Invalid TRON address format');
  }
  if (bytes.length !== 21 || bytes[0] !== TRON_PREFIX) throw new Error('Invalid TRON address payload');
  return bytes;
}

function toBase58(addrOrBytes) {
  const bytes = Buffer.isBuffer(addrOrBytes) ? addrOrBytes : toBytes(addrOrBytes);
  if (bytes.length !== 21 || bytes[0] !== TRON_PREFIX) throw new Error('Invalid TRON address bytes');
  return encodeCheck(bytes);
}

function toHex(addr) {
  return toBytes(addr).toString('hex');
}

/** Derive the TRON address of a secp256k1 private key (64 hex chars, optional 0x). */
function fromPrivateKey(privateKeyHex) {
  const { ethers } = require('ethers'); // lazy: unit tests of the other helpers need no deps
  const key = normalizePrivateKey(privateKeyHex);
  const uncompressed = ethers.SigningKey.computePublicKey('0x' + key, false); // 0x04 + X + Y
  const hash = ethers.keccak256('0x' + uncompressed.slice(4)); // drop 0x04 marker
  const account = Buffer.from(hash.slice(-40), 'hex');
  return toBase58(Buffer.concat([Buffer.from([TRON_PREFIX]), account]));
}

function normalizePrivateKey(k) {
  const s = String(k || '').trim().replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]{64}$/.test(s)) throw new Error('Private key must be 64 hex characters');
  return s.toLowerCase();
}

module.exports = { isValidAddress, toBytes, toBase58, toHex, fromPrivateKey, normalizePrivateKey, TRON_PREFIX };
