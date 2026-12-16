'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const address = require('../src/tron/address');
const base58 = require('../src/tron/base58');
const pb = require('../src/tron/protobuf');
const tx = require('../src/tron/tx');
const { parseUnits, formatUnits } = require('../src/units');

let ethers = null;
try { ethers = require('ethers').ethers; } catch (_) { /* deps not installed: signing tests are skipped */ }

const OWNER = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const TO = 'TLa2f6VPqDgRE67v1736s7bJ8Ray5wYjU7';
const HEAD = { number: 70000123, parentId: '00000000042c1a8b' + 'ab'.repeat(24), timestamp: 1765000000000 };

test('base58check: known TRON address <-> hex vector', () => {
  assert.equal(address.toBase58('41a614f803b6fd780986a42c78ec9c7f77e6ded13c'), OWNER);
  assert.equal(address.toHex(OWNER), '41a614f803b6fd780986a42c78ec9c7f77e6ded13c');
});

test('address validation rejects bad checksum, wrong prefix, junk', () => {
  assert.equal(address.isValidAddress(OWNER), true);
  assert.equal(address.isValidAddress('TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6u'), false);
  assert.equal(address.isValidAddress('0xdAC17F958D2ee523a2206206994597C13D831ec7'), false);
  assert.equal(address.isValidAddress(''), false);
  assert.equal(address.isValidAddress(null), false);
  assert.throws(() => base58.decodeCheck('1111111111'));
});

test('base58 round-trips leading zeros', () => {
  const buf = Buffer.from('0000ff10', 'hex');
  assert.deepEqual(base58.decode(base58.encode(buf)), buf);
});

test('protobuf varint/bytes round-trip incl. large int64', () => {
  const msg = Buffer.concat([pb.fieldVarint(1, 300), pb.fieldBytes(2, Buffer.from('hi')), pb.fieldVarint(3, (1n << 62n) + 5n)]);
  const f = pb.decode(msg);
  assert.equal(pb.first(f, 1).value, 300n);
  assert.equal(pb.first(f, 2).value.toString(), 'hi');
  assert.equal(pb.first(f, 3).value, (1n << 62n) + 5n);
  assert.throws(() => pb.decode(Buffer.from([0x0a, 0x05, 0x01])), /Truncated/);
});

test('TRC-10 sweep: build -> decode matches intent, txId = sha256(raw_data)', () => {
  const intent = { mode: 'trc10', owner: OWNER, to: TO, amount: 123456789n, assetId: '1002000' };
  const b = tx.buildSweep(intent, HEAD, { expirationSeconds: 60 });
  assert.equal(b.txId, crypto.createHash('sha256').update(b.rawData).digest('hex'));
  const d = tx.decodeRawData(b.rawData);
  assert.equal(d.timestamp, BigInt(HEAD.timestamp));
  assert.equal(d.expiration, BigInt(HEAD.timestamp) + 60000n);
  assert.equal(d.refBlockHash.toString('hex'), 'ab'.repeat(8));
  assert.equal(d.refBlockBytes.toString('hex'), (((HEAD.number - 1) & 0xffff).toString(16)).padStart(4, '0'));
});

test('TRC-20 sweep: calldata is transfer(to, amount) with exact padding and big amounts', () => {
  const amount = 10n ** 24n + 7n;
  const intent = { mode: 'trc20', owner: OWNER, to: TO, amount, contract: 'TAFjULxiVgT4qWk6UZwjqwZXTSaGaqnVp4', feeLimit: 50_000_000n };
  const b = tx.buildSweep(intent, HEAD);
  const d = tx.decodeRawData(b.rawData);
  assert.equal(d.feeLimit, 50_000_000n);
  const data = tx.encodeTrc20TransferData(TO, amount);
  assert.equal(data.length, 68);
  assert.equal(data.subarray(0, 4).toString('hex'), 'a9059cbb');
  assert.equal(BigInt('0x' + data.subarray(36).toString('hex')), amount);
  assert.equal(data.subarray(16, 36).toString('hex'), address.toHex(TO).slice(2));
});

test('self-check catches every kind of tampering', () => {
  const base = { mode: 'trc10', owner: OWNER, to: TO, amount: 5n, assetId: '1002000' };
  const b = tx.buildSweep(base, HEAD);
  for (const bad of [
    { ...base, amount: 6n },
    { ...base, to: OWNER },
    { ...base, owner: TO },
    { ...base, assetId: '1002001' }
  ]) assert.throws(() => tx.verifySweep(b.rawData, bad), /self-check failed/);
  const intent20 = { mode: 'trc20', owner: OWNER, to: TO, amount: 99n, contract: 'TAFjULxiVgT4qWk6UZwjqwZXTSaGaqnVp4', feeLimit: 1_000_000n };
  const b20 = tx.buildSweep(intent20, HEAD);
  for (const bad of [
    { ...intent20, amount: 100n },
    { ...intent20, to: OWNER },
    { ...intent20, contract: OWNER },
    { ...intent20, feeLimit: 2_000_000n }
  ]) assert.throws(() => tx.verifySweep(b20.rawData, bad), /self-check failed/);
});

test('build rejects zero amount, bad mode, missing feeLimit', () => {
  assert.throws(() => tx.buildSweep({ mode: 'trc10', owner: OWNER, to: TO, amount: 0n, assetId: '1' }, HEAD));
  assert.throws(() => tx.buildSweep({ mode: 'x', owner: OWNER, to: TO, amount: 1n }, HEAD));
  assert.throws(() => tx.buildSweep({ mode: 'trc20', owner: OWNER, to: TO, amount: 1n, contract: OWNER }, HEAD), /feeLimit/);
});

test('signing: signature recovers to the signer and has 65 bytes (r||s||0/1)', { skip: !ethers }, () => {
  const key = '1'.repeat(64);
  const sourceAddr = address.fromPrivateKey(key);
  const b = tx.buildSweep({ mode: 'trc10', owner: sourceAddr, to: TO, amount: 42n, assetId: '1002000' }, HEAD);
  const sig = tx.signTxId(b.txId, key);
  assert.equal(sig.length, 65);
  assert.ok(sig[64] === 0 || sig[64] === 1);
  const recovered = ethers.recoverAddress('0x' + b.txId, { r: '0x' + sig.subarray(0, 32).toString('hex'), s: '0x' + sig.subarray(32, 64).toString('hex'), v: 27 + sig[64] });
  const hex = '41' + recovered.slice(2).toLowerCase();
  assert.equal(address.toBase58(hex), sourceAddr);
  const full = tx.buildSignedHex(b.rawData, sig);
  const top = pb.decode(Buffer.from(full, 'hex'));
  assert.equal(pb.first(top, 1).value.equals(b.rawData), true);
  assert.equal(pb.first(top, 5).value.equals(sig), true);
});

test('fromPrivateKey derives the known address of private key 1', { skip: !ethers }, () => {
  // key 0x...01 -> Ethereum address 0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf
  const a = address.fromPrivateKey('0'.repeat(63) + '1');
  assert.equal(address.toHex(a), '417e5f4552091a69125d5dfcb7b8c2659029395bdf');
});

test('units: exact decimal parse/format, no float errors', () => {
  assert.equal(parseUnits('0.000001', 6), 1n);
  assert.equal(parseUnits('1234.5', 6), 1234500000n);
  assert.throws(() => parseUnits('0.0000001', 6));
  assert.throws(() => parseUnits('-1', 6));
  assert.equal(formatUnits(1234567890123n, 6), '1,234,567.890123');
  assert.equal(formatUnits(5n, 6), '0.000005');
});
