'use strict';
/**
 * Latency benchmark against mock TRON nodes with INJECTED network delay (no real network needed).
 *   node scripts/benchmark.js [rttMs=60] [slowNodeRttMs=400] [runs=6] [quorum=1] [profile=balanced]
 * Measures: time from "block containing the deposit appears on the node" to "signed transfer arrives at the node".
 */
const { NodePool } = require('../src/nodePool');
const { Trc10Adapter } = require('../src/tokenAdapter');
const { BlockWatcher } = require('../src/watcher');
const { Sweeper } = require('../src/sweeper');
const { StateStore } = require('../src/stateStore');
const { ResourceOracle } = require('../src/resourceOracle');
const { Metrics } = require('../src/metrics');
const { startMockNode } = require('../tests/helpers/mockNode');
const fs = require('fs');
const os = require('os');
const path = require('path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OWNER = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const DEST = 'TLa2f6VPqDgRE67v1736s7bJ8Ray5wYjU7';
const PROFILES = {
  turbo: { pollFastMs: 50, pollLeadMs: 200, nodesPerTick: 2, probeEnabled: true },
  balanced: { pollFastMs: 100, pollLeadMs: 150, nodesPerTick: 1, probeEnabled: true },
  economy: { pollFastMs: 250, pollLeadMs: 300, nodesPerTick: 1, probeEnabled: false },
  legacy: { pollFastMs: 250, pollLeadMs: 2800, nodesPerTick: 2, probeEnabled: false } // ~ previous behaviour: poll for the whole last second+
};
const logger = { info() {}, warn() {}, error() {}, debug() {} };

(async () => {
  const rtt = Number(process.argv[2] || 60);
  const slow = Number(process.argv[3] || 400);
  const runs = Number(process.argv[4] || 6);
  const fast = await startMockNode({ delayMs: rtt, blockMs: 3000 });
  const lag = await startMockNode({ delayMs: slow, shared: fast.st }); // second node: slow but healthy, SAME chain
  const config = { sourceAddress: OWNER, destinationAddress: DEST, privateKey: '1'.repeat(64), tokenMode: 'trc10', trc10TokenId: '1002000', expectedSymbol: 'BTT', expirationSeconds: 60, dryRun: false, minSweepTokens: '1', quorumReads: Number(process.argv[5] || 2), trxLowWarnSun: 0n, feeLimitSun: 50_000_000n, ...PROFILES[process.argv[6] || 'balanced'], pollSlowMs: 500, watchdogStallMs: 60000, blockIntervalMs: 3000, energySafetyPercent: 150, defaultEnergyEstimate: 130000, skipResourceCheck: false };
  const metrics = new Metrics();
  const pool = new NodePool({ nodes: [{ url: fast.url }, { url: lag.url }], timeoutMs: 2500, hedgeDelayMs: 250, quorumGraceMs: 200, rpsLimit: 20, logger, metrics });
  const adapter = new Trc10Adapter({ pool, owner: OWNER, tokenId: '1002000', expectedSymbol: 'BTT', logger });
  await adapter.init();
  const oracle = new ResourceOracle({ pool, adapter, config, logger });
  await oracle.refreshAll(0n);
  const state = new StateStore({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'bench-')), logger });
  const watcher = new BlockWatcher({ pool, config, logger, metrics });
  const sweeper = new Sweeper({ config, pool, adapter, state, watcher, notifier: { send() {} }, logger, metrics, oracle, signer: () => Buffer.alloc(65, 7) });
  sweeper.init();
  watcher.on('block', () => sweeper.onBlock());
  watcher.setProbe(sweeper.makeProbe());
  watcher.on('probe', (r) => sweeper.onProbe(r));
  watcher.start();
  pool.startKeepWarm({});
  await sleep(1500);

  const hits0 = Object.values(fast.st.hits).reduce((a, b) => a + b, 0);
  const blocks0 = fast.st.head;
  const lat = [];
  for (let i = 0; i < runs; i++) {
    // the deposit is part of the NEW block's state: set it just before the node's block tick, measure from the tick
    const h = fast.st.head;
    while (Date.now() - (fast.st.headAt || 0) < 3000 - 25 && fast.st.head === h) await sleep(2);
    fast.st.token = 5_000_000n;
    while (fast.st.head === h) await sleep(1);
    const blockAt = Date.now();
    const n0 = (fast.st.broadcastAt || []).length;
    while ((fast.st.broadcastAt || []).length === n0 && Date.now() - blockAt < 9000) await sleep(2);
    if ((fast.st.broadcastAt || []).length > n0) lat.push(fast.st.broadcastAt[n0] - blockAt);
    await sleep(300);
  }
  const hits1 = Object.values(fast.st.hits).reduce((a, b) => a + b, 0);
  const reqPerBlock = ((hits1 - hits0) / Math.max(1, fast.st.head - blocks0)).toFixed(1);
  watcher.stop(); pool.stopKeepWarm(); fast.close(); lag.close();
  lat.sort((a, b) => a - b);
  const avg = Math.round(lat.reduce((a, b) => a + b, 0) / (lat.length || 1));
  console.log(`simulated RTT: fast node ${rtt}ms, slow node ${slow}ms, block time 3000ms, ${lat.length}/${runs} deposits swept`);
  console.log(`block-visible -> transfer-at-node: min ${lat[0]}ms  median ${lat[Math.floor(lat.length / 2)]}ms  avg ${avg}ms  max ${lat[lat.length - 1]}ms`);
  console.log(`profile ${process.argv[6] || 'balanced'}: ~${reqPerBlock} requests per block (all nodes) => ~${Math.round(reqPerBlock * 28800).toLocaleString()} per day`);
  console.log('hot path inside the bot (detect->broadcast):', JSON.stringify(metrics.summary('detect_to_broadcast_ms')));
  process.exit(0);
})();
