'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { BlockWatcher, parseHead } = require('../src/watcher');
const { Trc10Adapter, Trc20Adapter, normalizeText } = require('../src/tokenAdapter');
const { Metrics } = require('../src/metrics');
const { parseConfig } = require('../src/config');

const logger = { info() {}, warn() {}, error() {}, debug() {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const block = (n) => ({ blockID: n.toString(16).padStart(64, '0'), block_header: { raw_data: { number: n, timestamp: 1765000000000 + n * 3000, parentHash: (n - 1).toString(16).padStart(64, '0') } } });

test('parseHead validates shape', () => {
  assert.equal(parseHead({}), null);
  assert.equal(parseHead({ blockID: 'zz' }), null);
  assert.equal(parseHead(block(100)).number, 100);
});

test('watcher emits each new block once, ignores stale answers, fires stall + recovered', async () => {
  let n = 100;
  const seq = [100, 100, 101, 100, 102]; // 100 after 101 = stale node
  const pool = {
    nodes: [{ url: 'u1', headNumber: 0 }],
    resetBreakers() {},
    async race() { const v = seq.length ? seq.shift() : n; return { data: block(v), node: 'u1', url: 'u1' }; }
  };
  const w = new BlockWatcher({ pool, config: { pollSlowMs: 20, pollFastMs: 20, watchdogStallMs: 6000, blockIntervalMs: 20, pollLeadMs: 0 }, logger, metrics: new Metrics() });
  const seen = [];
  w.on('block', (h) => seen.push(h.number));
  w.start();
  await sleep(250);
  w.stop();
  assert.deepEqual(seen, [100, 101, 102]);
  // stall detection
  let stalled = 0, recovered = 0, t = 0;
  const w2 = new BlockWatcher({ pool, config: { watchdogStallMs: 6000 }, logger, metrics: new Metrics(), now: () => t });
  w2.on('stall', () => stalled++); w2.on('recovered', () => recovered++);
  w2.lastNewBlockAt = 0; t = 7000; w2._checkStall(); w2._checkStall();
  assert.equal(stalled, 1);
  w2._onHead({ number: 5, id: 'a', parentId: 'b', timestamp: 1 });
  assert.equal(recovered, 1);
});

test('normalizeText decodes hex or plain', () => {
  assert.equal(normalizeText('425454'), 'BTT');
  assert.equal(normalizeText('BTT'), 'BTT');
});

test('TRC-10 adapter: verifies symbol, takes the LOWEST balance of several nodes', async () => {
  const pool = {
    nodes: [1, 2],
    async race() { return { data: { id: '1002000', name: 'BitTorrent', abbr: 'BTT', precision: 6 } }; },
    async readQuorum() {
      return { ok: [{ data: { balance: 9_000_000, assetV2: [{ key: '1002000', value: 500 }] }, node: 'a' }, { data: { balance: 9_000_000, assetV2: [{ key: '1002000', value: 450 }] }, node: 'b' }], errors: [] };
    }
  };
  const a = new Trc10Adapter({ pool, owner: 'x', tokenId: '1002000', expectedSymbol: 'BTT', logger });
  await a.init();
  assert.equal(a.decimals, 6);
  const b = await a.readBalances(2);
  assert.equal(b.token, 450n);
  assert.equal(b.trx, 9_000_000n);
  const wrong = new Trc10Adapter({ pool, owner: 'x', tokenId: '1002000', expectedSymbol: 'USDT', logger });
  await assert.rejects(wrong.init(), /Refusing to start/);
});

test('TRC-10 adapter: missing asset entry means zero, degraded flag when fewer nodes answer', async () => {
  const pool = { nodes: [1, 2], async readQuorum() { return { ok: [{ data: {}, node: 'a' }], errors: [] }; } };
  const a = new Trc10Adapter({ pool, owner: 'x', tokenId: '1002000', expectedSymbol: 'BTT', logger });
  const b = await a.readBalances(2);
  assert.equal(b.token, 0n);
  assert.equal(b.degraded, true);
  assert.equal(b.accountExists, false);
});

test('TRC-20 adapter: decodes ABI string symbol, refuses wrong token', async () => {
  const sym = '0'.repeat(62) + '20' + '0'.repeat(63) + '3' + Buffer.from('BTT').toString('hex').padEnd(64, '0');
  const pool = {
    nodes: [1],
    async race(path, body) {
      const r = body.function_selector === 'symbol()' ? sym : '0'.repeat(62) + '12';
      return { data: { result: { result: true }, constant_result: [r] } };
    }
  };
  const a = new Trc20Adapter({ pool, owner: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', contract: 'TAFjULxiVgT4qWk6UZwjqwZXTSaGaqnVp4', expectedSymbol: 'BTT', feeLimit: 1n, logger });
  await a.init();
  assert.equal(a.symbol, 'BTT');
  assert.equal(a.decimals, 18);
  const bad = new Trc20Adapter({ pool, owner: 'x', contract: 'y', expectedSymbol: 'USDT', feeLimit: 1n, logger });
  await assert.rejects(bad.init(), /Refusing to start/);
});

test('config: collects every problem; refuses same source/destination', () => {
  assert.throws(() => parseConfig({}), /PRIVATE_KEY[\s\S]*DESTINATION_ADDRESS[\s\S]*TOKEN_MODE/);
  let ok = true; try { require('ethers'); } catch (_) { ok = false; }
  if (!ok) return;
  const { fromPrivateKey } = require('../src/tron/address');
  const pk = '2'.repeat(64);
  assert.throws(() => parseConfig({ PRIVATE_KEY: pk, DESTINATION_ADDRESS: fromPrivateKey(pk), TOKEN_MODE: 'trc10' }), /differ/);
  assert.throws(() => parseConfig({ PRIVATE_KEY: pk, DESTINATION_ADDRESS: 'TLa2f6VPqDgRE67v1736s7bJ8Ray5wYjU7', TOKEN_MODE: 'trc20' }), /TRC20_CONTRACT/);
  const c = parseConfig({ PRIVATE_KEY: pk, DESTINATION_ADDRESS: 'TLa2f6VPqDgRE67v1736s7bJ8Ray5wYjU7', TOKEN_MODE: 'trc20', TRC20_CONTRACT: 'TAFjULxiVgT4qWk6UZwjqwZXTSaGaqnVp4' });
  assert.equal(c.quorumReads, 2);
});

test('plausible(): a node reporting a block far in the future cannot blind or poison the bot', () => {
  const { plausible } = require('../src/watcher');
  const prev = { number: 1000, timestamp: 1765000000000 };
  assert.equal(plausible(null, { number: 5, timestamp: 1 }), true);
  assert.equal(plausible(prev, { number: 1001, timestamp: prev.timestamp + 3000 }), true);
  assert.equal(plausible(prev, { number: 1003, timestamp: prev.timestamp + 12000 }), true); // missed slots happen
  assert.equal(plausible(prev, { number: 999, timestamp: prev.timestamp - 3000 }), true); // stale answer: handled elsewhere
  assert.equal(plausible(prev, { number: 900000, timestamp: prev.timestamp + 3000 }), false); // impossible jump
  assert.equal(plausible(prev, { number: 1001, timestamp: prev.timestamp - 5000 }), false); // time runs backwards
  assert.equal(plausible(prev, { number: 1000 + 1200, timestamp: prev.timestamp + 1200 * 3000 }), true); // long pause, consistent
});

test('watcher ignores a poisoned (self-consistent, far-future) head and keeps following the honest chain', async () => {
  const now = Date.now();
  const mk = (n, ts) => ({ blockID: n.toString(16).padStart(64, '0'), block_header: { raw_data: { number: n, timestamp: ts, parentHash: (n - 1).toString(16).padStart(64, '0') } } });
  let call = 0;
  const pool = {
    nodes: [{ url: 'u1', headNumber: 0 }],
    resetBreakers() {},
    async race() { call++; return { data: call === 3 ? mk(900000, now + 899900 * 3000) : mk(100 + call, now - 100000 + call * 3000), node: 'u1', url: 'u1' }; }
  };
  const w = new BlockWatcher({ pool, config: { pollSlowMs: 15, pollFastMs: 15, watchdogStallMs: 6000, blockIntervalMs: 15, pollLeadMs: 0 }, logger, metrics: new Metrics() });
  const seen = [];
  w.on('block', (h) => seen.push(h.number));
  w.start();
  await sleep(250);
  w.stop();
  assert.ok(seen.length >= 3);
  assert.ok(!seen.includes(900000));
});
