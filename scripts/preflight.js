'use strict';
/** npm run preflight  -  verifies the bot against the REAL network before any money is involved. */
require('dotenv').config();
const { parseConfig, ConfigError } = require('../src/config');
const { createLogger } = require('../src/logger');
const { Metrics } = require('../src/metrics');
const { NodePool } = require('../src/nodePool');
const { createAdapter } = require('../src/tokenAdapter');
const { ResourceOracle } = require('../src/resourceOracle');
const { runDeepPreflight } = require('../src/preflight');
const { verifyNetwork } = require('../src/network');

(async () => {
  let config;
  try {
    config = parseConfig(process.env);
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error('\n❌ ' + e.message + '\n');
      process.exit(1);
    }
    throw e;
  }
  const logger = createLogger({ level: 'warn', secrets: [config.privateKey, ...config.nodes.map((n) => n.apiKey)].filter(Boolean) });
  const pool = new NodePool({ nodes: config.nodes, timeoutMs: config.requestTimeoutMs, hedgeDelayMs: config.hedgeDelayMs, quorumGraceMs: config.quorumGraceMs, rpsLimit: config.rpsLimit, logger, metrics: new Metrics() });
  const adapter = createAdapter(config, pool, logger);
  const oracle = new ResourceOracle({ pool, adapter, config, logger });
  const report = await runDeepPreflight({ pool, config, adapter, oracle, verifyNetwork, logger });
  const icon = { ok: '✅', warn: '⚠️ ', fail: '❌' };
  console.log('\nTRON BTT bot - preflight report\n' + '='.repeat(40));
  for (const r of report) console.log(`${icon[r.status]} ${r.name}\n     ${r.detail}`);
  const failed = report.filter((r) => r.status === 'fail').length;
  const warned = report.filter((r) => r.status === 'warn').length;
  console.log(`\n${failed ? '❌ NOT READY' : warned ? '⚠️  READY WITH WARNINGS' : '✅ READY'}  (${failed} failed, ${warned} warnings)\n`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('Preflight crashed:', e.message);
  process.exit(1);
});
