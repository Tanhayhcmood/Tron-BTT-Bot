'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { NodePool, NodeError } = require('../src/nodePool');
const { InstanceLock } = require('../src/instanceLock');
const { ResourceOracle } = require('../src/resourceOracle');
const { Trc20Adapter } = require('../src/tokenAdapter');
const { probeCapabilities } = require('../src/preflight');
const { createLogger } = require('../src/logger');
const { Sweeper } = require('../src/sweeper');
const { StateStore } = require('../src/stateStore');
const { Metrics } = require('../src/metrics');
const { parseUnits } = require('../src/units');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const resp = (body, status = 200) => ({ ok: status < 300, status, headers: { get: () => null }, json: async () => body });
const OWNER = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const DEST = 'TLa2f6VPqDgRE67v1736s7bJ8Ray5wYjU7';

function pool(handlers, opts = {}) {
  const fetchImpl = async (url, init) => handlers[new URL(url).host](init, url);
  return new NodePool({ nodes: Object.keys(handlers).map((h) => ({ url: `https://${h}` })), fetchImpl, timeoutMs: 300, hedgeDelayMs: 30, ...opts });
}

/* ---------------- speed: nobody waits for a slow node ---------------- */

test('readQuorum: returns shortly after the FIRST answer when the second node is slow', async () => {
  const p = pool({ 'fast.t': async () => resp({ v: 5 }), 'slow.t': async () => { await sleep(250); return resp({ v: 9 }); } }, { quorumGraceMs: 40 });
  p.nodes[0].latency = 1; p.nodes[1].latency = 2;
  const t0 = Date.now();
  const r = await p.readQuorum('/x', {}, 2);
  assert.ok(Date.now() - t0 < 150, 'must not wait for the slow node');
  assert.equal(r.ok.length, 1);
  assert.equal(r.partial, true);
});

test('readQuorum: waits for both when both answer inside the grace window', async () => {
  const p = pool({ 'a.t': async () => resp({ v: 5 }), 'b.t': async () => { await sleep(15); return resp({ v: 3 }); } }, { quorumGraceMs: 100 });
  const r = await p.readQuorum('/x', {}, 2);
  assert.equal(r.ok.length, 2);
  assert.equal(r.partial, false);
});

test('broadcastRace: resolves at the first acceptance, slow/dead nodes do not delay it', async () => {
  const p = pool({ 'ok.t': async () => resp({ result: true }), 'dead.t': async () => { await sleep(280); throw new Error('x'); } });
  const t0 = Date.now();
  const bc = p.broadcastRace('/wallet/broadcasthex', {}, (i) => i.ok && i.data.result === true);
  const first = await bc.first;
  assert.equal(first.early, true);
  assert.ok(Date.now() - t0 < 120);
  const all = await bc.all;
  assert.equal(all.length, 2);
});

test('broadcastRace: when nobody accepts it waits for everyone and returns all answers', async () => {
  const p = pool({ 'a.t': async () => resp({ result: false, code: 'X' }), 'b.t': async () => resp({ result: false, code: 'Y' }) });
  const first = await p.broadcastRace('/wallet/broadcasthex', {}, (i) => i.ok && i.data.result === true).first;
  assert.equal(first.early, false);
  assert.equal(first.results.length, 2);
});

test('broadcast skips nodes that are known NOT to support it, but never ends up with zero targets', async () => {
  const calls = [];
  const p = pool({ 'a.t': async () => { calls.push('a'); return resp({ result: true }); }, 'b.t': async () => { calls.push('b'); return resp({ result: true }); } });
  p.setCaps('https://b.t', { broadcast: false });
  await p.broadcastRace('/wallet/broadcasthex', {}, () => false).all;
  assert.deepEqual(calls, ['a']);
  p.setCaps('https://a.t', { broadcast: false });
  calls.length = 0;
  await p.broadcastRace('/wallet/broadcasthex', {}, () => false).all;
  assert.equal(calls.length, 2);
});

/* ---------------- stability: request budget, 429 adaptation, failover ---------------- */

test('low-priority polling is throttled at the budget but hot-path calls always go through', async () => {
  let t = 0;
  const p = pool({ 'a.t': async () => resp({ ok: 1 }) }, { rpsLimit: 4, now: () => t });
  let throttled = 0;
  for (let i = 0; i < 10; i++) {
    try { await p.race('/x', {}, { priority: 'low' }); } catch (e) { if (e.kind === 'throttled') throttled++; }
  }
  assert.ok(throttled > 0, 'polling must be throttled');
  await p.race('/x', {}, { priority: 'high' }); // hot path never throttled
  t += 2000; // budget refills with time
  await p.race('/x', {}, { priority: 'low' });
});

test('a 429 lowers that node\'s request rate (adaptive back-off)', async () => {
  let t = 0;
  const p = pool({ 'a.t': async () => resp({}, 429), 'b.t': async () => resp({ ok: 1 }) }, { rpsLimit: 10, now: () => t });
  p.nodes[0].latency = 1; p.nodes[1].latency = 100;
  await p.race('/x', {});
  assert.ok(p.nodes[0].rps < 10);
});

test('forceFailover demotes the current best node', async () => {
  const p = pool({ 'a.t': async () => resp({ ok: 1 }), 'b.t': async () => resp({ ok: 1 }) });
  p.nodes[0].latency = 1; p.nodes[1].latency = 50;
  const r = p.forceFailover();
  assert.equal(r.from, 'a.t');
  assert.equal(r.to, 'b.t');
  assert.equal((await p.race('/x', {})).node, 'b.t');
});

/* ---------------- the Render lock bug ---------------- */

test('instance lock: a lock file left by a previous container/boot never blocks start-up', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-'));
  const file = path.join(dir, 'tron-btt-bot.lock');
  // same pid as ours (the classic container-restart case), and a different host
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, hostname: os.hostname(), bootId: '', startedAt: 'x' }));
  const a = new InstanceLock({ dir });
  await a.acquire();
  await a.release();
  fs.writeFileSync(file, JSON.stringify({ pid: 1, hostname: 'some-old-container', bootId: '', startedAt: 'x' }));
  const b = new InstanceLock({ dir });
  await b.acquire();
  await b.release();
  assert.equal(fs.existsSync(file), false);
});

test('instance lock: a genuinely running second instance IS refused', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-'));
  const first = new InstanceLock({ dir });
  await first.acquire();
  // simulate another live process: parent pid is alive and not ours
  fs.writeFileSync(first.file, JSON.stringify({ pid: process.ppid, hostname: os.hostname(), bootId: first.me.bootId, startedAt: 'now' }));
  const second = new InstanceLock({ dir });
  await assert.rejects(second.acquire(), /already running/);
});

/* ---------------- resources: never send a transfer that cannot be paid ---------------- */

function oracleFor(mode, over = {}) {
  const adapter = { mode };
  const config = { feeLimitSun: 50_000_000n, defaultEnergyEstimate: 130000, energySafetyPercent: 150, sourceAddress: OWNER, destinationAddress: DEST };
  const o = new ResourceOracle({ pool: {}, adapter, config, logger: null });
  Object.assign(o.s, over);
  return o;
}

test('TRC-20: enough energy -> only bandwidth is needed; free bandwidth may cover it', () => {
  const o = oracleFor('trc20', { estimateEnergy: 65000, energyAvailable: 1_000_000, bandwidthAvailable: 600 });
  assert.equal(o.assess({ trxSun: 0n, txBytes: 270 }).ok, true);
});

test('TRC-20: no energy -> needs TRX; refuses when TRX is short, passes when enough', () => {
  const o = oracleFor('trc20', { estimateEnergy: 65000, energyAvailable: 0, bandwidthAvailable: 0, energyFeeSun: 420 });
  const need = o.assess({ trxSun: 0n, txBytes: 270 }).needSun; // 97,500 energy * 420 + bw
  assert.ok(need > 40_000_000n && need < 50_000_000n);
  assert.equal(o.assess({ trxSun: need - 1n, txBytes: 270 }).ok, false);
  assert.equal(o.assess({ trxSun: need, txBytes: 270 }).ok, true);
});

test('TRC-20: refuses when the energy burn would exceed FEE_LIMIT (it would fail on-chain)', () => {
  const o = oracleFor('trc20', { estimateEnergy: 200000, energyAvailable: 0, energyFeeSun: 420 }); // 300k*420 = 126 TRX > 50
  const a = o.assess({ trxSun: 1_000_000_000n, txBytes: 270 });
  assert.equal(a.ok, false);
  assert.match(a.reason, /FEE_LIMIT/);
});

test('TRC-10 needs no energy, only bandwidth', () => {
  const o = oracleFor('trc10', { bandwidthAvailable: 0, bandwidthFeeSun: 1000 });
  const a = o.assess({ trxSun: 1_000_000n, txBytes: 200 });
  assert.equal(a.ok, true);
  assert.equal(o.assess({ trxSun: 100_000n, txBytes: 200 }).ok, false);
});

test('oracle parses chain params, account resources and simulated energy (incl. dynamic penalty)', async () => {
  const p = {
    async race(path) {
      if (path === '/wallet/getchainparameters') return { data: { chainParameter: [{ key: 'getEnergyFee', value: 210 }, { key: 'getTransactionFee', value: 1000 }] } };
      if (path === '/wallet/getaccountresource') return { data: { freeNetLimit: 600, freeNetUsed: 100, NetLimit: 50, NetUsed: 10, EnergyLimit: 1000, EnergyUsed: 250 } };
      throw new Error(path);
    }
  };
  const adapter = { mode: 'trc20', simulateTransfer: async () => ({ ok: true, energy: 70000 + 5000 }) };
  const o = new ResourceOracle({ pool: p, adapter, config: { sourceAddress: OWNER, destinationAddress: DEST, feeLimitSun: 1n, defaultEnergyEstimate: 1, energySafetyPercent: 100 }, logger: null });
  await o.refreshAll(5n);
  assert.equal(o.s.energyFeeSun, 210);
  assert.equal(o.s.energyAvailable, 750);
  assert.equal(o.s.bandwidthAvailable, 540);
  assert.equal(o.s.estimateEnergy, 75000);
});

test('Trc20Adapter.simulateTransfer: success, revert, and dynamic-energy penalty', async () => {
  const mk = (data) => new Trc20Adapter({ pool: { async race() { return { data }; } }, owner: OWNER, contract: 'TAFjULxiVgT4qWk6UZwjqwZXTSaGaqnVp4', expectedSymbol: 'BTT', feeLimit: 1n, logger: null });
  const ok = await mk({ result: { result: true }, energy_used: 30000, energy_penalty: 5000, transaction: { ret: [{ contractRet: 'SUCCESS' }] } }).simulateTransfer(DEST, 5n);
  assert.deepEqual([ok.ok, ok.energy], [true, 35000]);
  const bad = await mk({ result: { result: true }, energy_used: 100, transaction: { ret: [{ contractRet: 'REVERT' }] } }).simulateTransfer(DEST, 5n);
  assert.equal(bad.ok, false);
});

/* ---------------- sweeper uses the pre-check ---------------- */

function sweeperWithOracle(assessResult) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bttbot-'));
  const events = [];
  const broadcasts = [];
  const pool = {
    nodes: [{}, {}],
    broadcastRace(p, body) { broadcasts.push(body.transaction); return { first: Promise.resolve({ early: true, item: { node: 'n1' } }), all: Promise.resolve([{ node: 'n1', ok: true, data: { result: true } }]) }; },
    async race() { return { data: {} }; },
    async all() { return []; }
  };
  const adapter = {
    mode: 'trc10', symbol: 'BTT', decimals: 6,
    async readBalances() { return { token: parseUnits('10', 6), trx: 0n, degraded: false, nodes: [], accountExists: true }; },
    intent(amount, to) { return { mode: 'trc10', owner: OWNER, to, amount, assetId: '1002000' }; }
  };
  const oracle = { maybeRefresh() {}, assess: () => assessResult, s: {} };
  const watcher = { head: { number: 70000123, id: 'cd'.repeat(32), parentId: '00000000042c1a8b' + 'ab'.repeat(24), timestamp: 1765000000000 } };
  const config = { destinationAddress: DEST, privateKey: '1'.repeat(64), expirationSeconds: 60, dryRun: false, minSweepTokens: '1', quorumReads: 1, trxLowWarnSun: 0n, skipResourceCheck: false };
  const logger = { info() {}, warn() {}, error() {}, debug() {} };
  const s = new Sweeper({ config, pool, adapter, state: new StateStore({ dir, logger }), watcher, notifier: { send: (k, d) => events.push({ kind: k, ...d }) }, logger, metrics: new Metrics(), oracle, signer: () => Buffer.alloc(65, 7) });
  s.init();
  return { s, events, broadcasts };
}

test('sweeper: a transfer the wallet cannot pay for is NOT broadcast (alerts once with numbers)', async () => {
  const { s, events, broadcasts } = sweeperWithOracle({ ok: false, reason: 'TRX too low', detail: { needTrx: '40', haveTrx: '1' } });
  const r = await s._cycle({ manual: false });
  assert.equal(r.status, 'insufficient_resources');
  await s._cycle({ manual: false });
  assert.equal(broadcasts.length, 0);
  assert.equal(events.filter((e) => e.kind === 'insufficient_resources').length, 1);
});

test('sweeper: manual /emergency may override the pre-check', async () => {
  const { s, broadcasts } = sweeperWithOracle({ ok: false, reason: 'TRX too low', detail: {} });
  const r = await s.sweepNow();
  assert.equal(r.status, 'sent');
  assert.equal(broadcasts.length, 1);
});

test('sweeper: pre-check passes -> sent, and first acceptance is enough', async () => {
  const { s, broadcasts } = sweeperWithOracle({ ok: true, reason: '', detail: {} });
  assert.equal((await s._cycle({ manual: false })).status, 'sent');
  assert.equal(broadcasts.length, 1);
});

/* ---------------- capability probe + logs ---------------- */

test('probeCapabilities marks unsupported endpoints, keeps unknown ones, refuses if nobody can broadcast', async () => {
  const head = { blockID: 'a'.repeat(64), block_header: { raw_data: { number: 5, timestamp: 1, parentHash: 'b'.repeat(64) } } };
  const good = async (init, url) => {
    const path = new URL(url).pathname;
    if (path === '/wallet/broadcasthex') return resp({ result: false, code: 'OTHER_ERROR' });
    return resp(head);
  };
  const noBroadcast = async (init, url) => {
    const path = new URL(url).pathname;
    if (path === '/wallet/broadcasthex') return resp({}, 404);
    return resp(head);
  };
  const cfg = { tokenMode: 'trc10' };
  const logger = { warn() {}, info() {} };
  const p = pool({ 'good.t': good, 'nobc.t': noBroadcast });
  await probeCapabilities({ pool: p, config: cfg, logger });
  assert.equal(p.nodes[0].caps.broadcast, true);
  assert.equal(p.nodes[1].caps.broadcast, false);
  const p2 = pool({ 'nobc.t': noBroadcast });
  await assert.rejects(probeCapabilities({ pool: p2, config: cfg, logger }), /broadcasthex/);
});

test('logger keeps a redacted ring buffer for /logs', () => {
  const lines = [];
  const l = createLogger({ secrets: ['SUPERSECRETKEY'], sink: { log: (x) => lines.push(x), warn: (x) => lines.push(x), error: (x) => lines.push(x) } });
  l.info('using SUPERSECRETKEY now');
  assert.ok(!l.tail(5).join('').includes('SUPERSECRETKEY'));
  assert.equal(l.tail(5).length, 1);
});
