'use strict';
/**
 * Local TRON transaction construction, self-verification and signing.
 *
 * Transactions are built LOCALLY (no node round-trip on the hot path) from a cached reference block,
 * then decoded again and compared with the intent BEFORE signing, so an encoding bug or a tampered
 * input can never produce a signature for the wrong recipient / amount / token.
 */
const crypto = require('crypto');
const pb = require('./protobuf');
const address = require('./address');

const CONTRACT_TYPE = Object.freeze({ TRANSFER_ASSET: 2, TRIGGER_SMART: 31 });
const TYPE_URL = Object.freeze({
  [CONTRACT_TYPE.TRANSFER_ASSET]: 'type.googleapis.com/protocol.TransferAssetContract',
  [CONTRACT_TYPE.TRIGGER_SMART]: 'type.googleapis.com/protocol.TriggerSmartContract'
});
const TRC20_TRANSFER_SELECTOR = 'a9059cbb';
const MAX_INT64 = (1n << 63n) - 1n;

const sha256 = (b) => crypto.createHash('sha256').update(b).digest();

/* ---------------- contract encoders ---------------- */

function encodeTransferAsset({ assetId, owner, to, amount }) {
  return Buffer.concat([
    pb.fieldBytes(1, Buffer.from(String(assetId), 'ascii')),
    pb.fieldBytes(2, address.toBytes(owner)),
    pb.fieldBytes(3, address.toBytes(to)),
    pb.fieldVarint(4, amount)
  ]);
}

function encodeTrc20TransferData(to, amount) {
  const toBytes = address.toBytes(to);
  const arg1 = Buffer.concat([Buffer.alloc(12), toBytes.subarray(1)]); // 20-byte account id, left padded
  const hexAmount = BigInt(amount).toString(16).padStart(64, '0');
  if (hexAmount.length > 64) throw new Error('Amount does not fit in uint256');
  return Buffer.concat([Buffer.from(TRC20_TRANSFER_SELECTOR, 'hex'), arg1, Buffer.from(hexAmount, 'hex')]);
}

function encodeTriggerSmart({ owner, contract, data }) {
  return Buffer.concat([
    pb.fieldBytes(1, address.toBytes(owner)),
    pb.fieldBytes(2, address.toBytes(contract)),
    pb.fieldBytes(4, data)
  ]);
}

function encodeContract(type, valueBuf) {
  const any = Buffer.concat([pb.fieldBytes(1, Buffer.from(TYPE_URL[type], 'ascii')), pb.fieldBytes(2, valueBuf)]);
  return Buffer.concat([pb.fieldVarint(1, type), pb.fieldBytes(2, any)]);
}

/* ---------------- raw_data ---------------- */

/** Fields are emitted in ascending field-number order == the canonical form the node hashes. */
function encodeRawData({ refBlockBytes, refBlockHash, expiration, timestamp, contract, feeLimit = 0n }) {
  if (!Buffer.isBuffer(refBlockBytes) || refBlockBytes.length !== 2) throw new Error('refBlockBytes must be 2 bytes');
  if (!Buffer.isBuffer(refBlockHash) || refBlockHash.length !== 8) throw new Error('refBlockHash must be 8 bytes');
  return Buffer.concat([
    pb.fieldBytes(1, refBlockBytes),
    pb.fieldBytes(4, refBlockHash),
    pb.fieldVarint(8, expiration),
    pb.fieldBytes(11, contract),
    pb.fieldVarint(14, timestamp),
    pb.fieldVarint(18, feeLimit)
  ]);
}

function encodeSignedTransaction(rawData, signatures) {
  return Buffer.concat([pb.fieldBytes(1, rawData), ...signatures.map((s) => pb.fieldBytes(5, s))]);
}

const txIdOf = (rawData) => sha256(rawData).toString('hex');

function decodeRawData(rawData) {
  const f = pb.decode(rawData);
  const contracts = pb.all(f, 11).map((c) => {
    const cf = pb.decode(c.value);
    const type = Number(pb.first(cf, 1)?.value ?? 0n);
    const anyF = pb.decode(pb.first(cf, 2).value);
    return {
      type,
      typeUrl: pb.first(anyF, 1).value.toString('ascii'),
      value: pb.first(anyF, 2).value
    };
  });
  const num = (n) => BigInt(pb.first(f, n)?.value ?? 0n);
  return {
    refBlockBytes: pb.first(f, 1)?.value ?? Buffer.alloc(0),
    refBlockHash: pb.first(f, 4)?.value ?? Buffer.alloc(0),
    expiration: num(8),
    timestamp: num(14),
    feeLimit: num(18),
    contracts
  };
}

/* ---------------- reference block ---------------- */

/**
 * head = { number, id(hex 32 bytes), parentId(hex 32 bytes), timestamp }
 * We reference the PARENT of the head block: it is already known by every node that has the head,
 * which avoids TaPoS errors on slightly lagging nodes.
 */
function refBlockFromHead(head) {
  const parentNumber = BigInt(head.number) - 1n;
  if (parentNumber < 0n) throw new Error('Cannot reference a block before genesis');
  if (!/^[0-9a-f]{64}$/i.test(head.parentId || '')) throw new Error('Invalid parent block id');
  const numBuf = Buffer.alloc(8);
  numBuf.writeBigUInt64BE(parentNumber);
  return {
    refBlockBytes: numBuf.subarray(6, 8),
    refBlockHash: Buffer.from(head.parentId, 'hex').subarray(8, 16)
  };
}

/* ---------------- build + verify + sign ---------------- */

/**
 * intent = { mode:'trc10'|'trc20', owner, to, amount(BigInt), assetId?, contract?, feeLimit?(BigInt sun) }
 * head   = { number, parentId, timestamp }
 */
function buildSweep(intent, head, { expirationSeconds = 60 } = {}) {
  const amount = BigInt(intent.amount);
  if (amount <= 0n) throw new Error('Amount must be positive');
  if (amount > MAX_INT64 && intent.mode === 'trc10') throw new Error('Amount exceeds int64');

  let type;
  let value;
  let feeLimit = 0n;
  if (intent.mode === 'trc10') {
    type = CONTRACT_TYPE.TRANSFER_ASSET;
    value = encodeTransferAsset({ assetId: intent.assetId, owner: intent.owner, to: intent.to, amount });
  } else if (intent.mode === 'trc20') {
    type = CONTRACT_TYPE.TRIGGER_SMART;
    value = encodeTriggerSmart({
      owner: intent.owner,
      contract: intent.contract,
      data: encodeTrc20TransferData(intent.to, amount)
    });
    feeLimit = BigInt(intent.feeLimit ?? 0n);
    if (feeLimit <= 0n) throw new Error('TRC-20 transfers require a positive feeLimit');
  } else {
    throw new Error(`Unknown mode ${intent.mode}`);
  }

  const { refBlockBytes, refBlockHash } = refBlockFromHead(head);
  const timestamp = BigInt(head.timestamp);
  const expiration = timestamp + BigInt(expirationSeconds) * 1000n;
  const rawData = encodeRawData({
    refBlockBytes,
    refBlockHash,
    expiration,
    timestamp,
    contract: encodeContract(type, value),
    feeLimit
  });
  verifySweep(rawData, intent);
  return { rawData, txId: txIdOf(rawData), expiration: Number(expiration), feeLimit };
}

/** Decode raw_data and assert it matches the intent byte-for-byte. Throws on ANY mismatch. */
function verifySweep(rawData, intent) {
  const d = decodeRawData(rawData);
  const fail = (m) => {
    throw new Error(`Transaction self-check failed: ${m}`);
  };
  if (d.contracts.length !== 1) fail('expected exactly one contract');
  if (d.refBlockBytes.length !== 2 || d.refBlockHash.length !== 8) fail('bad reference block');
  if (d.expiration <= d.timestamp) fail('expiration must be after timestamp');
  const c = d.contracts[0];
  const ownerB = address.toBytes(intent.owner);
  const toB = address.toBytes(intent.to);
  const amount = BigInt(intent.amount);

  if (intent.mode === 'trc10') {
    if (c.type !== CONTRACT_TYPE.TRANSFER_ASSET || c.typeUrl !== TYPE_URL[c.type]) fail('wrong contract type');
    if (d.feeLimit !== 0n) fail('unexpected feeLimit');
    const f = pb.decode(c.value);
    if (pb.first(f, 1).value.toString('ascii') !== String(intent.assetId)) fail('asset id mismatch');
    if (!pb.first(f, 2).value.equals(ownerB)) fail('owner mismatch');
    if (!pb.first(f, 3).value.equals(toB)) fail('recipient mismatch');
    if (BigInt(pb.first(f, 4).value) !== amount) fail('amount mismatch');
  } else {
    if (c.type !== CONTRACT_TYPE.TRIGGER_SMART || c.typeUrl !== TYPE_URL[c.type]) fail('wrong contract type');
    if (d.feeLimit !== BigInt(intent.feeLimit)) fail('feeLimit mismatch');
    const f = pb.decode(c.value);
    if (!pb.first(f, 1).value.equals(ownerB)) fail('owner mismatch');
    if (!pb.first(f, 2).value.equals(address.toBytes(intent.contract))) fail('contract mismatch');
    if (pb.first(f, 3)) fail('unexpected call_value');
    const data = pb.first(f, 4).value;
    if (data.length !== 68) fail('bad call data length');
    if (data.subarray(0, 4).toString('hex') !== TRC20_TRANSFER_SELECTOR) fail('not a transfer() call');
    if (!data.subarray(4, 16).equals(Buffer.alloc(12))) fail('bad address padding');
    if (!data.subarray(16, 36).equals(toB.subarray(1))) fail('recipient mismatch');
    if (BigInt('0x' + data.subarray(36, 68).toString('hex')) !== amount) fail('amount mismatch');
  }
  return d;
}

/**
 * Sign the 32-byte txId with secp256k1. TRON signature = r(32) || s(32) || recoveryId(1: 0/1).
 */
const keyCache = new Map();
function signingKeyFor(privateKeyHex) {
  const norm = address.normalizePrivateKey(privateKeyHex);
  let k = keyCache.get(norm);
  if (!k) {
    const { ethers } = require('ethers');
    k = new ethers.SigningKey('0x' + norm);
    keyCache.set(norm, k);
  }
  return k;
}

function signTxId(txIdHex, privateKeyHex) {
  const key = signingKeyFor(privateKeyHex);
  const sig = key.sign('0x' + txIdHex);
  return Buffer.concat([
    Buffer.from(sig.r.slice(2), 'hex'),
    Buffer.from(sig.s.slice(2), 'hex'),
    Buffer.from([sig.yParity])
  ]);
}

function buildSignedHex(rawData, signature) {
  return encodeSignedTransaction(rawData, [signature]).toString('hex');
}

module.exports = {
  CONTRACT_TYPE,
  TYPE_URL,
  encodeTrc20TransferData,
  encodeRawData,
  decodeRawData,
  encodeTransferAsset,
  encodeTriggerSmart,
  encodeContract,
  refBlockFromHead,
  buildSweep,
  verifySweep,
  signTxId,
  buildSignedHex,
  encodeSignedTransaction,
  txIdOf
};
