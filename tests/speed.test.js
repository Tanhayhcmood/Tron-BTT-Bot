'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { BlockWatcher } = require('../src/watcher');
const { Sweeper } = require('../src/sweeper');
const { StateStore } = require('../src/stateStore');
const { Metrics } = require('../src/metrics');
const { parseUnits } = require('../src/units');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const logger = { info() {}, warn() {}, error() {}, debug() {} };
const OWNER = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const DEST = 'TLa2f6VPqDgRE67v1736s7bJ8Ray5wYjU7';

/* ---------------- phase-locked polling ---------------- */

test('phase lock: blocks are noticed within a tick of their appearance using far fewer requests than naive polling', async () => {
  const BLOCK = 100;
  const t0 = Date.now();
  const numberAt = (t) => 1000 + Math.floor((t - t0) / BLOCK);
  let requests = 0;
  const mk = (n) => ({ blockID: n.toString(16).padStart(64, '0'), block_header: { raw_data: { number: n, timestamp: t0 + (n - 1000) * BLOCK, parentHash: (n - 1).toString(16).padStart(64, '0') } } });
  const pool = {
    nodes: [{ url: 'u', headNumber: 0 }],
    resetBreakers() {},
    async race() { requests++; return { data: mk(numberAt(Date.now())), node: 'u', url: 'u' }; }
  };
  const w = new BlockWatcher({ pool, config: { pollFastMs: 10, pollSlowMs: 50, pollLeadMs: 25, watchdogStallMs: 6000, blockIntervalMs: BLOCK, probeEnabled: false }, logger, metrics: new Metrics() });
  const lags = [];
  w.on('block', (h) => { if (w.offsetMs !== null) lags.push(Date.now() - (t0 + (h.number - 1000) * BLOCK)); });
  w.start();
  await sleep(BLOCK * 40);
  w.stop();
  assert.ok(w.offsetMs !== null, 'offset must be learned');
  assert.ok(lags.length >= 25, `locked-phase blocks seen: ${lags.length}`);
  lags.sort((a, b) => a - b);
  const median = lags[Math.floor(lags.length / 2)];
  assert.ok(median <= 25, `median detection lag ${median}ms`);
  const naive = BLOCK / 10; // polling every 10 ms
  assert.ok(requests / 40 < naive * 0.7, `requests per block ${(requests / 40).toFixed(1)} vs naive ${naive}`);
});

test('phase lock never trusts its prediction blindly: an overdue block is polled for regardless', async () => {
  const BLOCK = 100;
  const t0 = Date.now();
  let stopAt = Infinity; // blocks stop appearing -> then resume late
  const mk = (n) => ({ blockID: n.toString(16).padStart(64, '0'), block_header: { raw_data: { number: n, timestamp: t0 + (n - 1000) * BLOCK, parentHash: (n - 1).toString(16).padStart(64, '0') } } });
  const pool = { nodes: [{ url: 'u', headNumber: 0 }], resetBreakers() {}, async race() { const t = Math.min(Date.now(), stopAt); return { data: mk(1000 + Math.floor((t - t0) / BLOCK)), node: 'u', url: 'u' }; } };
  const w = new BlockWatcher({ pool, config: { pollFastMs: 10, pollSlowMs: 50, pollLeadMs: 20, watchdogStallMs: 60000, blockIntervalMs: BLOCK, probeEnabled: false }, logger, metrics: new Metrics() });
  const seen = [];
  w.on('block', (h) => seen.push(h.number));
  w.start();
  await sleep(BLOCK * 12);
  stopAt = Date.now(); // chain pauses (missed slots)
  await sleep(BLOCK * 6);
  stopAt = Infinity; // chain resumes with a jump
  await sleep(BLOCK * 3);
  w.stop();
  const last = seen.at(-1);
  assert.ok(last >= 1000 + 18, `watcher recovered after the pause (last head ${last})`);
});

/* ---------------- probe fast path ---------------- */

function mk(over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'speed-'));
  const events = [];
  const fake = {
    nodes: [{}],
    broadcasts: 0,
    headOf: (u) => over.heads?.[u] ?? 0,
    broadcastRace(p, body, ok) { this.broadcasts++; const item = { node: 'n', ok: true, data: { result: true } }; return { first: Promise.resolve({ early: true, item }), all: Promise.resolve([item]) }; },
    async all() { return []; },
    async race() { return { data: {} }; }
  };
  const adapter = { mode: 'trc10', symbol: 'BTT', decimals: 6, reads: 0, async readBalances() { this.reads++; return { token: parseUnits('9', 6), trx: 9_000_000n, urls: [], nodes: [], degraded: false, accountExists: true }; }, intent(a, to) { return { mode: 'trc10', owner: OWNER, to, amount: a, assetId: '1002000' }; } };
  const watcher = { head: { number: 70000123, id: 'cd'.repeat(32), parentId: '00000000042c1a8b' + 'ab'.repeat(24), timestamp: 1765000000000 } };
  const config = { destinationAddress: DEST, privateKey: '1'.repeat(64), expirationSeconds: 60, dryRun: false, minSweepTokens: '1', quorumReads: 1, trxLowWarnSun: 0n, skipResourceCheck: true };
  const state = new StateStore({ dir, logger });
  const s = new Sweeper({ config, pool: fake, adapter, state, watcher, notifier: { send: (k, d) => events.push({ kind: k, ...d }) }, logger, metrics: new Metrics(), signer: () => Buffer.alloc(65, 7) });
  s.init();
  return { s, fake, adapter, state, events };
}
const probeRes = (over = {}) => ({ token: parseUnits('5', 6), trx: 9_000_000n, urls: ['u1'], degraded: false, startedAt: Date.now(), ...over });

test('probe fast path: a deposit seen by the probe is swept at once using THAT balance (no second read)', async () => {
  const { s, fake, adapter } = mk();
  await s.onProbe(probeRes());
  assert.equal(fake.broadcasts, 1);
  assert.equal(adapter.reads, 0, 'must not read the balance again');
  assert.ok(s.state.data.pending);
});

test('probe ignored: below threshold, paused, in flight, backing off, busy', async () => {
  for (const setup of [
    (x) => ({ res: probeRes({ token: parseUnits('0.5', 6) }) }),
    (x) => { x.state.data.paused = true; return { res: probeRes() }; },
    (x) => { x.state.data.pending = { txId: 'a' }; return { res: probeRes() }; },
    (x) => { x.s.skipBlocks = 2; return { res: probeRes() }; },
    (x) => { x.s.busy = true; return { res: probeRes() }; }
  ]) {
    const x = mk();
    const { res } = setup(x);
    await x.s.onProbe(res);
    assert.equal(x.fake.broadcasts, 0);
  }
});

test('probe answers from a node that has not yet seen our last confirmed transfer are discarded (no stale over-send)', async () => {
  const { s, fake } = mk({ heads: { u1: 99, u2: 105 } });
  s.lastConfirmedBlock = 100;
  await s.onProbe(probeRes({ urls: ['u1'] }));
  assert.equal(fake.broadcasts, 0);
  await s.onProbe(probeRes({ urls: ['u2'] }));
  assert.equal(fake.broadcasts, 1);
});

test('makeProbe returns null (no request) while a transfer is in flight or the bot is paused', async () => {
  const { s, adapter, state } = mk();
  const probe = s.makeProbe();
  assert.ok(await probe());
  assert.equal(adapter.reads, 1);
  state.data.pending = { txId: 'x' };
  assert.equal(await probe(), null);
  state.data.pending = null;
  state.data.paused = true;
  assert.equal(await probe(), null);
  assert.equal(adapter.reads, 1);
});

test('the first deposit seen by BOTH the probe and the block event is still swept exactly once', async () => {
  const { s, fake } = mk();
  await Promise.all([s.onProbe(probeRes()), s.onBlock(), s.onProbe(probeRes())]);
  await s.onBlock();
  assert.equal(fake.broadcasts, 1);
});

test('config: speed profiles and overrides', () => {
  let ok = true;
  try { require('ethers'); } catch (_) { ok = false; }
  if (!ok) return;
  const { parseConfig } = require('../src/config');
  const base = { PRIVATE_KEY: '2'.repeat(64), DESTINATION_ADDRESS: DEST, TOKEN_MODE: 'trc10' };
  assert.equal(parseConfig({ ...base }).pollFastMs, 100);
  assert.equal(parseConfig({ ...base, SPEED_PROFILE: 'economy' }).probeEnabled, false);
  assert.equal(parseConfig({ ...base, SPEED_PROFILE: 'turbo' }).nodesPerTick, 2);
  assert.equal(parseConfig({ ...base, SPEED_PROFILE: 'turbo', POLL_FAST_MS: '30' }).pollFastMs, 30);
  assert.throws(() => parseConfig({ ...base, SPEED_PROFILE: 'warp' }), /SPEED_PROFILE/);
});

/* ---------------- the fast path must never spam ---------------- */

test('DRY_RUN: the fast path builds once per amount, never every tick (no notification/CPU spam)', async () => {
  const x = mk();
  x.s.config.dryRun = true;
  let t = Date.now();
  x.s.now = () => t;
  for (let i = 0; i < 20; i++) { t += 100; await x.s.onProbe(probeRes()); }
  assert.equal(x.events.filter((e) => e.kind === 'dry_run').length, 1);
  assert.equal(x.fake.broadcasts, 0);
  t += 61_000;
  await x.s.onProbe(probeRes({ token: parseUnits('7', 6) })); // a different amount after the hold -> reported again
  assert.equal(x.events.filter((e) => e.kind === 'dry_run').length, 2);
});

test('a rejected broadcast is retried with a TIME back-off, not on every 100 ms probe tick', async () => {
  const x = mk();
  let calls = 0;
  x.fake.broadcastRace = function () { calls++; const item = { node: 'n', ok: true, data: { result: false, code: 'SERVER_BUSY', message: '' } }; return { first: Promise.resolve({ early: false, results: [item] }), all: Promise.resolve([item]) }; };
  let t = Date.now();
  x.s.now = () => t;
  for (let i = 0; i < 20; i++) { t += 50; await x.s.onProbe(probeRes()); } // 1 s of 50 ms ticks
  assert.ok(calls <= 4, `hammered the nodes ${calls} times in 1 s`);
  t += 10_000;
  await x.s.onProbe(probeRes());
  assert.ok(calls >= 2, 'but it does retry after the back-off');
});

test('resource pre-check failures are re-evaluated once a second on the fast path (no log/alert storm)', async () => {
  const x = mk();
  let assessed = 0;
  x.s.config.skipResourceCheck = false;
  x.s.oracle = { maybeRefresh() {}, assess: () => { assessed++; return { ok: false, reason: 'low TRX', detail: {} }; }, s: {} };
  let t = Date.now();
  x.s.now = () => t;
  for (let i = 0; i < 30; i++) { t += 100; await x.s.onProbe(probeRes()); }
  assert.ok(assessed <= 4, `assessed ${assessed} times in 3 s`);
  assert.equal(x.events.filter((e) => e.kind === 'insufficient_resources').length, 1);
  assert.equal(x.fake.broadcasts, 0);
});
