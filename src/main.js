'use strict';
/**
 * TRON BTT transfer bot - entry point.
 * Start-up is strict (fail fast on anything suspicious), run-time is forgiving (retry, fail over, never crash on a bad RPC).
 */
require('dotenv').config();
const http = require('http');
const { parseConfig, ConfigError } = require('./config');
const { createLogger } = require('./logger');
const { Metrics } = require('./metrics');
const { NodePool } = require('./nodePool');
const { createAdapter } = require('./tokenAdapter');
const { BlockWatcher } = require('./watcher');
const { Sweeper } = require('./sweeper');
const { StateStore } = require('./stateStore');
const { TelegramNotifier, NullNotifier } = require('./telegram');
const { InstanceLock } = require('./instanceLock');
const os = require('os');
const path = require('path');
const { ResourceOracle } = require('./resourceOracle');
const { probeCapabilities } = require('./preflight');
const { verifyNetwork } = require('./network');
const { parseHead } = require('./watcher');
const TelegramRateLimiter = require('./rateLimiter');
const { formatUnits } = require('./units');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function retry(fn, { attempts = 8, baseMs = 500, label, logger }) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      logger.warn(`${label} failed (attempt ${i}/${attempts})`, { reason: e.message });
      if (i < attempts) await sleep(Math.min(baseMs * 2 ** (i - 1), 8000));
    }
  }
  throw lastErr;
}

async function main() {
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

  const secrets = [
    config.privateKey,
    '0x' + config.privateKey,
    config.telegram?.token,
    config.telegram?.password,
    ...config.nodes.map((n) => n.apiKey),
    ...config.nodes.filter((n) => { try { return new URL(n.url).pathname.length > 1; } catch (_) { return false; } }).map((n) => n.url)
  ].filter(Boolean);
  const logger = createLogger({ level: config.logLevel, secrets });
  const metrics = new Metrics();

  if (typeof process.getuid === 'function' && process.getuid() === 0 && !config.allowRoot) {
    logger.error('Refusing to run as root (set ALLOW_ROOT=true to override, not recommended)');
    process.exit(1);
  }
  if (config.nodes.length < 2) logger.warn('Only one TRON node configured - add a second provider for redundancy');

  // the lock lives in the OS temp dir on purpose: it must NOT survive a container restart (see instanceLock.js)
  const lock = new InstanceLock({ dir: config.lockDir || os.tmpdir(), logger });
  try {
    await lock.acquire();
  } catch (e) {
    logger.error(e.message);
    process.exit(1);
  }

  const pool = new NodePool({
    nodes: config.nodes,
    timeoutMs: config.requestTimeoutMs,
    hedgeDelayMs: config.hedgeDelayMs,
    quorumGraceMs: config.quorumGraceMs,
    rpsLimit: config.rpsLimit,
    logger,
    metrics
  });
  const adapter = createAdapter(config, pool, logger);
  const state = new StateStore({ dir: config.dataDir || path.join(process.cwd(), 'data'), logger });
  await state.load();
  const watcher = new BlockWatcher({ pool, config, logger, metrics });

  const oracle = new ResourceOracle({ pool, adapter, config, logger });
  const runtime = { lagMs: 0 };
  let genesis = '';
  let sweeper; // assigned below; the notifier only needs it lazily
  const ctx = () => ({ sweeper, pool, watcher, state, adapter, oracle, genesis, runtime });
  const notifier = config.telegram
    ? new TelegramNotifier({ config, getContext: ctx, limiter: new TelegramRateLimiter(), logger, metrics })
    : new NullNotifier();
  sweeper = new Sweeper({ config, pool, adapter, state, watcher, notifier, logger, metrics, oracle });

  /* ---------- start-up verification ---------- */
  genesis = await retry(() => verifyNetwork({ pool, config, logger }), { label: 'network check', logger });
  // which node supports which endpoint (a node without /wallet/broadcasthex is excluded from broadcasting)
  await retry(() => probeCapabilities({ pool, config, logger }), { label: 'capability probe', attempts: 4, logger });
  await retry(() => adapter.init(), { label: 'token check', logger });
  sweeper.init();
  await oracle.refreshAll(0n); // chain prices + current energy/bandwidth (best effort)

  const bal = await retry(() => adapter.readBalances(config.quorumReads), { label: 'initial balance', logger });
  logger.info('wallet ready', {
    source: config.sourceAddress,
    destination: config.destinationAddress,
    balance: `${formatUnits(bal.token, adapter.decimals)} ${adapter.symbol}`,
    trx: formatUnits(bal.trx, 6)
  });
  if (!bal.accountExists) logger.warn('source account is not activated on-chain yet (needs a first TRX/asset deposit)');
  try {
    const { data } = await pool.race('/wallet/getaccount', { address: config.destinationAddress, visible: true });
    if (Object.keys(data).length === 0) {
      logger.warn('destination account is NOT activated yet: the first transfer will burn ~1 TRX extra to create it');
    }
  } catch (e) {
    logger.warn('could not check destination account', { reason: e.message });
  }

  /* ---------- wiring ---------- */
  watcher.on('block', () => {
    sweeper.onBlock();
  });
  watcher.setProbe(sweeper.makeProbe());
  watcher.on('probe', (res) => {
    sweeper.onProbe(res);
  });
  watcher.on('stall', (d) => notifier.send('stall', d));
  watcher.on('recovered', (d) => notifier.send('recovered', { number: d.head.number }));

  /* ---------- health endpoints (no secrets, host names only) ---------- */
  // event-loop lag: if the process is hung (not just the network down) the liveness probe must fail so Render restarts it
  let lagLast = Date.now();
  const lagTimer = setInterval(() => {
    const t = Date.now();
    runtime.lagMs = Math.max(0, t - lagLast - 1000);
    lagLast = t;
  }, 1000);
  lagTimer.unref?.();

  const server = http.createServer((req, res) => {
    const url = (req.url || '/').split('?')[0];
    if (url === '/healthz') {
      // LIVENESS: 200 while the process itself is responsive - a TRON/RPC outage must NOT make Render restart us in a loop
      const alive = runtime.lagMs < 15000;
      res.writeHead(alive ? 200 : 503, { 'Content-Type': 'text/plain' });
      res.end(alive ? 'ok' : 'event loop stalled');
    } else if (url === '/health' || url === '/' || url === '/metrics') {
      // /healthz is public and minimal. Everything with operational detail needs HEALTH_TOKEN (Render URLs are public).
      const given = (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || new URL(req.url || '/', 'http://x').searchParams.get('token') || '';
      const authorized = !!config.healthToken && given.length === config.healthToken.length && require('crypto').timingSafeEqual(Buffer.from(given), Buffer.from(config.healthToken));
      const nodes = pool.snapshot();
      const healthy = nodes.some((n) => n.state === 'closed') && watcher.head && watcher.ageMs < config.watchdogStallMs;
      if (url === '/metrics') {
        if (!authorized) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(metrics.snapshot()));
        return;
      }
      res.writeHead(healthy ? 200 : 503, { 'Content-Type': 'application/json' });
      const brief = { status: healthy ? 'ok' : 'degraded' };
      res.end(JSON.stringify(authorized ? {
        ...brief,
        paused: state.paused,
        dryRun: config.dryRun,
        headBlock: watcher.head ? watcher.head.number : null,
        headAgeMs: watcher.head ? watcher.ageMs : null,
        pending: !!state.data.pending,
        eventLoopLagMs: runtime.lagMs,
        nodes
      } : brief));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  server.on('error', (e) => logger.error('health server error', { reason: e.message }));
  server.listen(config.port, () => logger.info('health endpoint listening', { port: config.port }));

  {
    // rough request volume so the operator can check it against the provider's quota BEFORE going live
    const ticks = Math.max(1, Math.ceil((config.pollLeadMs + 150) / config.pollFastMs));
    const perTick = (config.nodesPerTick > 1 && config.nodes.length > 1 ? 2 : 1) + (config.probeEnabled ? 1 : 0);
    const perBlock = ticks * perTick + 3;
    const perDay = Math.round((86400 / (config.blockIntervalMs / 1000)) * perBlock);
    logger.info('polling profile', { profile: config.speedProfile, tickMs: config.pollFastMs, leadMs: config.pollLeadMs, probe: config.probeEnabled, approxRequestsPerDay: perDay, note: 'spread over your nodes; compare with the provider quota' });
  }
  pool.startKeepWarm({
    onHead: (node, data) => {
      const h = parseHead(data);
      if (h) node.headNumber = Math.max(node.headNumber, h.number);
    }
  });
  watcher.start();
  // wait (bounded) for the first block so the start-up log and the first health answer reflect real chain connectivity
  {
    const until = Date.now() + 15000;
    while (!watcher.head && Date.now() < until) await sleep(50);
    if (!watcher.head) logger.warn('no block received within 15s of start-up; continuing, the watcher keeps retrying');
  }
  await notifier.start();
  notifier.send('startup', {
    source: config.sourceAddress,
    destination: config.destinationAddress,
    mode: adapter.mode,
    symbol: adapter.symbol,
    nodes: config.nodes.length,
    dryRun: config.dryRun
  });
  logger.info('bot is running', { mode: adapter.mode, symbol: adapter.symbol, dryRun: config.dryRun });

  /* ---------- graceful shutdown ---------- */
  let shuttingDown = false;
  async function shutdown(reason, code = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('shutting down', { reason });
    watcher.stop();
    pool.stopKeepWarm();
    clearInterval(lagTimer);
    const deadline = Date.now() + 5000;
    while (sweeper.busy && Date.now() < deadline) await sleep(100);
    await state.save();
    notifier.send('shutdown', { reason });
    await sleep(500); // let the last notification leave
    await notifier.stop();
    server.close();
    await lock.release();
    process.exit(code);
  }
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('unhandledRejection', (e) => logger.error('unhandled rejection', { reason: String(e && e.message ? e.message : e) }));
  process.on('uncaughtException', (e) => {
    logger.error('uncaught exception', { reason: e.message });
    shutdown('uncaught exception', 1);
  });
}

main().catch((e) => {
  console.error('❌ Fatal start-up error:', String(e.message || e).replace(/\b(?:0x)?[0-9a-fA-F]{64}\b/g, '[HEX64]'));
  process.exit(1);
});
