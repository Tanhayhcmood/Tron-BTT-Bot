'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { NodePool, parseJsonSafe } = require('../src/nodePool');
const { Trc10Adapter } = require('../src/tokenAdapter');
const { Sweeper } = require('../src/sweeper');
const { StateStore } = require('../src/stateStore');
const { Metrics } = require('../src/metrics');
const { parseUnits } = require('../src/units');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const resp = (body, status = 200) => ({ ok: status < 300, status, headers: { get: () => null }, json: async () => body, text: async () => JSON.stringify(body) });
const textResp = (text) => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => text });
const OWNER = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const DEST = 'TLa2f6VPqDgRE67v1736s7bJ8Ray5wYjU7';
const logger = { info() {}, warn() {}, error() {}, debug() {} };

function pool(handlers, opts = {}) {
  return new NodePool({ nodes: Object.keys(handlers).map((h) => ({ url: `https://${h}` })), fetchImpl: async (u, i) => handlers[new URL(u).host](i, u), timeoutMs: 300, hedgeDelayMs: 30, ...opts });
}

/* ---- precision: balances above 2^53 must survive JSON parsing ---- */

test('parseJsonSafe keeps 17+ digit integers exact (BTT TRC-10 balances > 9 billion BTT)', () => {
  const o = parseJsonSafe('{"assetV2":[{"key":"1002000","value":990000000000000000}],"balance":12345,"n":[1,2]}');
  assert.equal(o.assetV2[0].value, '990000000000000000');
  assert.equal(o.balance, 12345);
  assert.deepEqual(o.n, [1, 2]);
  assert.equal(BigInt(o.assetV2[0].value), 990000000000000000n);
});

test('TRC-10 adapter reads a 990-billion-BTT balance exactly through the real pool', async () => {
  const p = pool({ 'a.t': async () => textResp('{"balance":5000000,"assetV2":[{"key":"1002000","value":990000000000000001}]}') });
  const a = new Trc10Adapter({ pool: p, owner: OWNER, tokenId: '1002000', expectedSymbol: 'BTT', logger });
  const b = await a.readBalances(1);
  assert.equal(b.token, 990000000000000001n);
});

/* ---- freshness: never act on a lagging node ---- */

test('minHead ranks up-to-date nodes first', async () => {
  const calls = [];
  const p = pool({ 'lag.t': async () => { calls.push('lag'); return resp({ ok: 1 }); }, 'fresh.t': async () => { calls.push('fresh'); return resp({ ok: 1 }); } });
  p.nodes[0].latency = 1; p.nodes[0].headNumber = 99; // fastest but behind
  p.nodes[1].latency = 80; p.nodes[1].headNumber = 100;
  await p.race('/x', {}, { minHead: 100 });
  assert.equal(calls[0], 'fresh');
});

test('balance from a lagging node is ignored when a fresh node answered (deposit not missed, no stale over-send)', async () => {
  const p = pool({
    'lag.t': async () => resp({ balance: 1, assetV2: [] }), // still shows 0 BTT
    'fresh.t': async () => resp({ balance: 1, assetV2: [{ key: '1002000', value: 42 }] })
  }, { quorumGraceMs: 50 });
  p.nodes[0].headNumber = 99; p.nodes[1].headNumber = 100;
  const a = new Trc10Adapter({ pool: p, owner: OWNER, tokenId: '1002000', expectedSymbol: 'BTT', logger });
  const b = await a.readBalances(2, { minHead: 100 });
  assert.equal(b.token, 42n);
});

/* ---- breaker/budget interplay ---- */

test('polling still tries nodes when every breaker is open (no 60s blind spot)', async () => {
  const p = pool({ 'a.t': async () => resp({ ok: 1 }) });
  p.nodes[0].openUntil = Date.now() + 60000;
  const r = await p.race('/x', {}, { priority: 'low' });
  assert.deepEqual(r.data, { ok: 1 });
});

test('a node that lacks an optional endpoint is excluded for it and a 404 probe never trips the breaker', async () => {
  const calls = [];
  const p = pool({ 'a.t': async () => { calls.push('a'); return resp({ id: 1 }); }, 'b.t': async () => { calls.push('b'); return resp({}, 404); } });
  p.setCaps('https://b.t', { solidity: false });
  await p.race('/walletsolidity/x', {}, { capability: 'solidity' });
  assert.deepEqual(calls, ['a']);
  await assert.rejects(p.callNode(p.nodes[1], '/y', {}));
  p.clearFailures('https://b.t');
  assert.equal(p.nodes[1].failures, 0);
});

test('keep-warm refreshes idle nodes and reports their head', async () => {
  const seen = [];
  let n = 0;
  const p = pool({ 'a.t': async () => { n++; return resp({ x: 1 }); } });
  p.nodes[0].lastOkAt = 0;
  p.startKeepWarm({ intervalMs: 30, onHead: (node, d) => seen.push(d.x) });
  await sleep(120);
  p.stopKeepWarm();
  assert.ok(n >= 1 && seen.length >= 1);
});

/* ---- sweeper robustness ---- */

function mkSweeper(over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bttbot-'));
  const events = [];
  const broadcastData = over.broadcastData || [{ result: true }];
  const fake = {
    nodes: [{ caps: {} }],
    broadcasts: 0,
    broadcastRace(p, body, ok) { this.broadcasts++; const items = broadcastData.map((d, i) => ({ node: 'n' + i, ok: true, data: d })); const acc = items.find(ok); return { first: Promise.resolve(acc ? { early: true, item: acc } : { early: false, results: items }), all: Promise.resolve(items) }; },
    async all() { return []; },
    async race(p, b, o) { if (p.includes('solidity')) { await sleep(over.solidityDelay || 0); return { data: {} }; } return { data: over.info || {} }; }
  };
  const adapter = { mode: 'trc10', symbol: 'BTT', decimals: 6, async readBalances() { return { token: parseUnits('10', 6), trx: 9_000_000n, degraded: false, nodes: [], accountExists: true }; }, intent(a, to) { return { mode: 'trc10', owner: OWNER, to, amount: a, assetId: '1002000' }; } };
  const watcher = { head: { number: 70000123, id: 'cd'.repeat(32), parentId: '00000000042c1a8b' + 'ab'.repeat(24), timestamp: 1765000000000 } };
  const config = { destinationAddress: DEST, privateKey: '1'.repeat(64), expirationSeconds: 60, dryRun: false, minSweepTokens: '1', quorumReads: 1, trxLowWarnSun: 0n, skipResourceCheck: true };
  const state = new StateStore({ dir, logger });
  const s = new Sweeper({ config, pool: fake, adapter, state, watcher, notifier: { send: (k, d) => events.push({ kind: k, ...d }) }, logger, metrics: new Metrics(), signer: () => Buffer.alloc(65, 7) });
  s.init();
  return { s, state, events, fake };
}

test('a persistent "balance not sufficient" is NOT retried silently forever: escalates after 4 blocks', async () => {
  const stale = { result: false, code: 'CONTRACT_VALIDATE_ERROR', message: Buffer.from('assetBalance is not sufficient.').toString('hex') };
  const { s, events } = mkSweeper({ broadcastData: [stale] });
  for (let i = 0; i < 3; i++) assert.equal((await s._cycle({ manual: false })).status, 'stale_balance');
  assert.equal(events.length, 0);
  const r = await s._cycle({ manual: false });
  assert.equal(r.status, 'failed');
  assert.ok(events.some((e) => e.kind === 'broadcast_failed'));
});

test('slow/hung solidity endpoint never delays the next sweep (finalization is off the hot path)', async () => {
  const { s, state, fake } = mkSweeper({ solidityDelay: 400 });
  state.data.finalizing.push({ txId: 'a'.repeat(64), blockNumber: 1, since: Date.now() });
  const t0 = Date.now();
  const r = await s._cycle({ manual: false });
  assert.equal(r.status, 'sent');
  assert.ok(Date.now() - t0 < 150, `cycle took ${Date.now() - t0}ms`);
  assert.equal(fake.broadcasts, 1);
});

test('after a confirmed transfer the oracle deducts what the transfer consumed', async () => {
  const { s, state } = mkSweeper({ info: { id: 'x', blockNumber: 5, fee: 0, receipt: { energy_usage: 30000, net_usage: 270 } } });
  const oracle = { s: { energyAvailable: 100000, bandwidthAvailable: 600, resourcesAt: 5 }, maybeRefresh() {}, assess: () => ({ ok: true }), noteConsumed(r) { this.s.energyAvailable -= r.energy_usage; this.s.bandwidthAvailable -= r.net_usage; } };
  s.oracle = oracle;
  state.data.pending = { txId: 'x', amount: '10000000', symbol: 'BTT', createdAt: 0, expiration: Date.now() + 1e9, rebroadcasts: 0 };
  await s._cycle({ manual: false });
  assert.equal(state.data.history.at(-1).status, 'confirmed');
  assert.equal(oracle.s.energyAvailable, 70000);
  assert.equal(oracle.s.bandwidthAvailable, 330);
  assert.equal(oracle.s.resourcesAt, 0);
});

test('real ResourceOracle.noteConsumed never goes negative', () => {
  const { ResourceOracle } = require('../src/resourceOracle');
  const o = new ResourceOracle({ pool: {}, adapter: { mode: 'trc20' }, config: {}, logger });
  o.s.energyAvailable = 10; o.s.bandwidthAvailable = 5;
  o.noteConsumed({ energy_usage: 999, net_usage: 999 });
  assert.equal(o.s.energyAvailable, 0);
  assert.equal(o.s.bandwidthAvailable, 0);
  o.noteConsumed(undefined);
});
