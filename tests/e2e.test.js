'use strict';
/**
 * End-to-end over REAL HTTP against a mock TRON node: watcher -> balance -> build/verify -> broadcast race -> confirm -> finalize.
 * (Signing is stubbed so this runs without dependencies; the real signer is covered by tron.test.js when ethers is installed.)
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { NodePool } = require('../src/nodePool');
const { Trc10Adapter } = require('../src/tokenAdapter');
const { BlockWatcher } = require('../src/watcher');
const { Sweeper } = require('../src/sweeper');
const { StateStore } = require('../src/stateStore');
const { ResourceOracle } = require('../src/resourceOracle');
const { Metrics } = require('../src/metrics');
const { verifyNetwork } = require('../src/network');
const { startMockNode } = require('./helpers/mockNode');
const { probeCapabilities } = require('../src/preflight');
const pb = require('../src/tron/protobuf');
const tx = require('../src/tron/tx');

const OWNER = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const DEST = 'TLa2f6VPqDgRE67v1736s7bJ8Ray5wYjU7';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const logger = { info() {}, warn() {}, error() {}, debug() {} };

test('E2E: deposit -> detected -> swept (full amount, once) -> confirmed -> finalized, with a dead node in the pool', async (t) => {
  const mock = await startMockNode();
  t.after(() => mock.close());
  const config = {
    sourceAddress: OWNER, destinationAddress: DEST, privateKey: '1'.repeat(64), tokenMode: 'trc10', trc10TokenId: '1002000', expectedSymbol: 'BTT',
    expirationSeconds: 60, dryRun: false, minSweepTokens: '1', quorumReads: 2, trxLowWarnSun: 0n, feeLimitSun: 50_000_000n,
    pollFastMs: 40, pollSlowMs: 100, pollLeadMs: 80, blockIntervalMs: 250, nodesPerTick: 1, probeEnabled: true, watchdogStallMs: 60000, energySafetyPercent: 150, defaultEnergyEstimate: 130000, skipResourceCheck: false, expectedGenesis: ''
  };
  const events = [];
  const metrics = new Metrics();
  // second node is dead (connection refused): the bot must work anyway
  const pool = new NodePool({ nodes: [{ url: mock.url }, { url: 'http://127.0.0.1:1' }], timeoutMs: 400, hedgeDelayMs: 50, quorumGraceMs: 60, rpsLimit: 100, logger, metrics });
  // network check disagrees? only one node answers -> still passes (dead node is just logged)
  await verifyNetwork({ pool, config, logger });
  await probeCapabilities({ pool, config, logger });
  assert.equal(pool.nodes[0].caps.broadcast, true);

  const adapter = new Trc10Adapter({ pool, owner: OWNER, tokenId: '1002000', expectedSymbol: 'BTT', logger });
  await adapter.init();
  const oracle = new ResourceOracle({ pool, adapter, config, logger });
  await oracle.refreshAll(0n);
  const state = new StateStore({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-')), logger });
  const watcher = new BlockWatcher({ pool, config, logger, metrics });
  const sweeper = new Sweeper({ config, pool, adapter, state, watcher, notifier: { send: (k, d) => events.push({ kind: k, ...d }) }, logger, metrics, oracle, signer: () => Buffer.alloc(65, 7) });
  sweeper.init();
  watcher.on('block', () => sweeper.onBlock());
  watcher.setProbe(sweeper.makeProbe());
  watcher.on('probe', (r) => sweeper.onProbe(r));
  watcher.start();
  t.after(() => watcher.stop());

  await sleep(600); // several blocks, nothing to sweep
  assert.equal(mock.st.broadcasts.length, 0);
  mock.st.token = 25_000_000n; // a deposit of 25 BTT arrives

  const deadline = Date.now() + 10000;
  while (Date.now() < deadline && !events.some((e) => e.kind === 'sweep_finalized')) await sleep(100);

  const kinds = events.map((e) => e.kind);
  assert.deepEqual(kinds.filter((k) => k !== 'low_trx'), ['sweep_sent', 'sweep_confirmed', 'sweep_finalized']);
  assert.deepEqual(mock.st.broadcasts, [25_000_000n], 'exactly one transfer of the full amount');
  assert.equal(mock.st.token, 0n);
  assert.equal(state.data.history.at(-1).status, 'confirmed');
  assert.equal(state.data.history.at(-1).finalized, true);
  const stats = metrics.snapshot();
  assert.ok(stats.timings.detect_to_broadcast_ms.max < 1500, `hot path took ${stats.timings.detect_to_broadcast_ms.max}ms`);
  console.log('      hot path (detect->broadcast):', JSON.stringify(stats.timings.detect_to_broadcast_ms));
});
