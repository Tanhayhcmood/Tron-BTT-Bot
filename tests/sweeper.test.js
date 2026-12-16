'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Sweeper, classifyBroadcast } = require('../src/sweeper');
const { StateStore } = require('../src/stateStore');
const { Metrics } = require('../src/metrics');
const pb = require('../src/tron/protobuf');
const tx = require('../src/tron/tx');
const { parseUnits } = require('../src/units');

const OWNER = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const DEST = 'TLa2f6VPqDgRE67v1736s7bJ8Ray5wYjU7';
const HEAD = { number: 70000123, id: 'cd'.repeat(32), parentId: '00000000042c1a8b' + 'ab'.repeat(24), timestamp: 1765000000000 };
const hexMsg = (t) => Buffer.from(t, 'utf8').toString('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const logger = { info() {}, warn() {}, error() {}, debug() {} };

class FakePool {
  constructor() {
    this.nodes = [{ url: 'https://n1' }, { url: 'https://n2' }];
    this.broadcasts = [];
    this.broadcastData = [{ result: true }, { result: true }]; // per node
    this.info = new Map();
    this.solid = new Map();
    this.infoFails = false;
  }
  async all(p, body) {
    if (p === '/wallet/broadcasthex') {
      this.broadcasts.push(body.transaction);
      return this.nodes.map((n, i) => ({ node: `n${i + 1}`, ok: true, data: this.broadcastData[i] }));
    }
    if (p === '/wallet/gettransactioninfobyid') return this.nodes.map((n, i) => ({ node: `n${i + 1}`, ok: true, data: this.info.get(body.value) || {} }));
    throw new Error('unexpected ' + p);
  }
  broadcastRace(p, body, isAccepted) {
    this.broadcasts.push(body.transaction);
    const items = this.nodes.map((n, i) => ({ node: `n${i + 1}`, ok: true, data: this.broadcastData[i] }));
    const acc = items.find(isAccepted);
    return { first: Promise.resolve(acc ? { early: true, item: acc } : { early: false, results: items }), all: Promise.resolve(items) };
  }
  async race(p, body) {
    if (p === '/wallet/gettransactioninfobyid') {
      if (this.infoFails) throw new Error('nodes down');
      return { data: this.info.get(body.value) || {}, node: 'n1', url: 'https://n1' };
    }
    if (p === '/walletsolidity/gettransactioninfobyid') return { data: this.solid.get(body.value) || {}, node: 'n1' };
    throw new Error('unexpected ' + p);
  }
}

function setup(over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bttbot-'));
  const pool = new FakePool();
  const events = [];
  const notifier = { send: (kind, d) => events.push({ kind, ...d }) };
  const adapter = {
    mode: 'trc10',
    symbol: 'BTT',
    decimals: 6,
    balance: parseUnits('100', 6),
    trx: parseUnits('50', 6),
    degraded: false,
    reads: 0,
    async readBalances() {
      this.reads++;
      if (this.delay) await sleep(this.delay);
      return { token: this.balance, trx: this.trx, degraded: this.degraded, nodes: ['n1'], accountExists: true };
    },
    intent(amount, to) { return { mode: 'trc10', owner: OWNER, to, amount, assetId: '1002000' }; }
  };
  const watcher = { head: { ...HEAD }, ageMs: 0 };
  const config = { destinationAddress: DEST, privateKey: '1'.repeat(64), expirationSeconds: 60, dryRun: false, minSweepTokens: '1', quorumReads: 1, trxLowWarnSun: parseUnits('5', 6), ...over };
  const state = new StateStore({ dir, logger });
  const sweeper = new Sweeper({ config, pool, adapter, state, watcher, notifier, logger, metrics: new Metrics(), signer: () => Buffer.alloc(65, 7) });
  sweeper.init();
  return { sweeper, pool, adapter, state, events, watcher, dir };
}
const kinds = (events) => events.map((e) => e.kind);

test('idle: balance below the dust threshold is not swept', async () => {
  const { sweeper, pool, adapter } = setup();
  adapter.balance = parseUnits('0.5', 6);
  const r = await sweeper._cycle({ manual: false });
  assert.equal(r.status, 'idle');
  assert.equal(pool.broadcasts.length, 0);
});

test('sweeps the FULL balance to the destination; broadcast tx decodes to exactly that', async () => {
  const { sweeper, pool, adapter, state, events } = setup();
  adapter.balance = 123456789n;
  const r = await sweeper._cycle({ manual: false });
  assert.equal(r.status, 'sent');
  assert.equal(pool.broadcasts.length, 1);
  const top = pb.decode(Buffer.from(pool.broadcasts[0], 'hex'));
  const raw = tx.decodeRawData(pb.first(top, 1).value);
  const inner = pb.decode(raw.contracts[0].value);
  assert.equal(BigInt(pb.first(inner, 4).value), 123456789n);
  assert.equal(pb.first(inner, 3).value.toString('hex'), '41' + require('../src/tron/address').toHex(DEST).slice(2));
  assert.ok(state.data.pending);
  assert.deepEqual(kinds(events), ['sweep_sent']);
  await state.save();
  assert.ok(JSON.parse(fs.readFileSync(path.join(state.dir, 'state.json'), 'utf8')).pending.txId);
});

test('no double send while a transfer is in flight; unchanged tx is re-broadcast (idempotent)', async () => {
  const { sweeper, pool } = setup();
  await sweeper._cycle({ manual: false });
  const first = pool.broadcasts[0];
  const r2 = await sweeper._cycle({ manual: false });
  const r3 = await sweeper._cycle({ manual: false });
  assert.equal(r2.status, 'pending');
  assert.equal(r3.status, 'pending');
  const unique = new Set(pool.broadcasts);
  assert.equal(unique.size, 1, 'only ever the SAME signed transaction');
  assert.equal(pool.broadcasts[0], first);
  assert.ok(pool.broadcasts.length >= 2, 'rebroadcast happened');
});

test('confirmation -> history, finalization notice later', async () => {
  const { sweeper, pool, state, events, adapter } = setup();
  await sweeper._cycle({ manual: false });
  const { txId } = state.data.pending;
  pool.info.set(txId, { id: txId, blockNumber: 70000125, fee: 270000, receipt: { net_usage: 270 } });
  adapter.balance = 0n;
  const r = await sweeper._cycle({ manual: false });
  assert.equal(r.status, 'idle'); // confirmed, and the same cycle already looked at the (now empty) balance
  assert.equal(state.data.pending, null);
  assert.equal(state.data.history.at(-1).status, 'confirmed');
  assert.equal(state.data.totals.count, 1);
  await sleep(30); // the first background finalization probe (not final yet) completes
  pool.solid.set(txId, { id: txId });
  await sweeper._cycle({ manual: false });
  await sleep(30); // finalization runs in the background now (never on the hot path)
  assert.deepEqual(kinds(events), ['sweep_sent', 'sweep_confirmed', 'sweep_finalized']);
  assert.equal(state.data.history.at(-1).finalized, true);
});

test('on-chain failure is reported, backs off, and auto-pauses after 5 in a row', async () => {
  const { sweeper, pool, state, events } = setup();
  for (let i = 0; i < 5; i++) {
    sweeper.skipBlocks = 0;
    await sweeper._cycle({ manual: false });
    const { txId } = state.data.pending;
    pool.info.set(txId, { id: txId, blockNumber: 1, fee: 10_000_000, result: 'FAILED', resMessage: hexMsg('REVERT') });
    const r = await sweeper._cycle({ manual: false });
    assert.equal(r.status, 'failed');
    HEAD.timestamp += 3000; // new txId each attempt (different timestamp)
  }
  assert.equal(state.paused, true);
  assert.ok(kinds(events).includes('sweep_failed'));
  assert.ok(events.some((e) => e.kind === 'broadcast_failed' && /AUTO-PAUSED/.test(e.reason)));
  const before = pool.broadcasts.length;
  await sweeper._cycle({ manual: false });
  assert.equal(pool.broadcasts.length, before, 'paused: nothing more is sent');
  HEAD.timestamp = 1765000000000;
});

test('expiry: only after an all-node check; then the funds are re-swept', async () => {
  const { sweeper, pool, state, watcher, events } = setup();
  await sweeper._cycle({ manual: false });
  const first = state.data.pending;
  watcher.head = { ...HEAD, timestamp: first.expiration + 10_000 };
  const r = await sweeper._cycle({ manual: false });
  assert.ok(kinds(events).includes('sweep_expired'));
  assert.equal(r.status, 'sent');
  assert.notEqual(state.data.pending.txId, first.txId);
});

test('expiry is cancelled if ANY node actually has the transaction', async () => {
  const { sweeper, pool, state, watcher, events, adapter } = setup();
  await sweeper._cycle({ manual: false });
  const { txId, expiration } = state.data.pending;
  watcher.head = { ...HEAD, timestamp: expiration + 10_000 };
  // fast path (race) sees nothing, but the all-node lookup finds it
  const orig = pool.race.bind(pool);
  pool.race = async (p, b) => (p === '/wallet/gettransactioninfobyid' ? { data: {} } : orig(p, b));
  pool.info.set(txId, { id: txId, blockNumber: 9, fee: 1 });
  adapter.balance = 0n;
  const r = await sweeper._cycle({ manual: false });
  assert.equal(r.status, 'idle');
  assert.equal(state.data.history.at(-1).status, 'confirmed');
  assert.ok(!kinds(events).includes('sweep_expired'));
});

test('node outage while tracking keeps the transfer pending (never guesses)', async () => {
  const { sweeper, pool, state } = setup();
  await sweeper._cycle({ manual: false });
  pool.infoFails = true;
  const r = await sweeper._cycle({ manual: false });
  assert.equal(r.status, 'pending');
  assert.ok(state.data.pending);
});

test('stale balance rejection right after a sweep is harmless (no alert, no backoff)', async () => {
  const { sweeper, pool, events } = setup();
  pool.broadcastData = [
    { result: false, code: 'CONTRACT_VALIDATE_ERROR', message: hexMsg('Validate TransferAssetActuator error, assetBalance is not sufficient.') },
    { result: false, code: 'CONTRACT_VALIDATE_ERROR', message: hexMsg('Validate TransferAssetActuator error, assetBalance is not sufficient.') }
  ];
  const r = await sweeper._cycle({ manual: false });
  assert.equal(r.status, 'stale_balance');
  assert.equal(events.length, 0);
  assert.equal(sweeper.skipBlocks, 0);
});

test('no TRX/bandwidth: alerts once (cooldown) and backs off exponentially', async () => {
  const { sweeper, pool, events } = setup();
  pool.broadcastData = [{ result: false, code: 'BANDWITH_ERROR', message: hexMsg('Account resource insufficient error.') }, { result: false, code: 'BANDWITH_ERROR', message: hexMsg('Account resource insufficient error.') }];
  await sweeper._cycle({ manual: false });
  assert.equal(sweeper.skipBlocks, 0); // first failure: retry next block
  await sweeper._cycle({ manual: false });
  assert.equal(sweeper.skipBlocks, 1);
  await sweeper._cycle({ manual: false }); // skipped
  await sweeper._cycle({ manual: false });
  assert.equal(events.filter((e) => e.kind === 'insufficient_resources').length, 1);
});

test('one node accepting is enough; duplicate answer counts as accepted', async () => {
  const a = setup();
  a.pool.broadcastData = [{ result: false, code: 'SERVER_BUSY', message: '' }, { result: true }];
  assert.equal((await a.sweeper._cycle({ manual: false })).status, 'sent');
  const b = setup();
  b.pool.broadcastData = [{ result: false, code: 'DUP_TRANSACTION_ERROR', message: '' }, { result: false, code: 'SERVER_BUSY' }];
  assert.equal((await b.sweeper._cycle({ manual: false })).status, 'sent');
});

test('dry run builds and verifies but never broadcasts', async () => {
  const { sweeper, pool, events } = setup({ dryRun: true });
  const r = await sweeper._cycle({ manual: false });
  assert.equal(r.status, 'dry_run');
  assert.equal(pool.broadcasts.length, 0);
  assert.deepEqual(kinds(events), ['dry_run']);
});

test('pause stops automatic sweeps; manual /emergency still works even below the dust threshold', async () => {
  const { sweeper, pool, state, adapter } = setup();
  await state.setPaused(true);
  assert.equal((await sweeper._cycle({ manual: false })).status, 'paused');
  adapter.balance = parseUnits('0.25', 6);
  assert.equal((await sweeper.sweepNow()).status, 'sent');
  assert.equal(pool.broadcasts.length, 1);
});

test('concurrent block events never cause concurrent cycles (one broadcast only)', async () => {
  const { sweeper, pool, adapter } = setup();
  adapter.delay = 30;
  await Promise.all([sweeper.onBlock(), sweeper.onBlock(), sweeper.onBlock()]);
  assert.equal(new Set(pool.broadcasts).size, 1);
});

test('low TRX warning is rate limited', async () => {
  const { sweeper, adapter, events } = setup();
  adapter.balance = 0n;
  adapter.trx = parseUnits('1', 6);
  await sweeper._cycle({ manual: false });
  await sweeper._cycle({ manual: false });
  assert.equal(events.filter((e) => e.kind === 'low_trx').length, 1);
});

test('classifyBroadcast understands node answers', () => {
  assert.equal(classifyBroadcast({ node: 'a', ok: true, data: { result: true } }).accepted, true);
  assert.equal(classifyBroadcast({ node: 'a', ok: true, data: { code: 'DUP_TRANSACTION_ERROR' } }).accepted, true);
  assert.equal(classifyBroadcast({ node: 'a', ok: true, data: { code: 'BANDWITH_ERROR', message: hexMsg('x') } }).kind, 'insufficient_resources');
  assert.equal(classifyBroadcast({ node: 'a', ok: false, error: new Error('down') }).kind, 'network');
});
