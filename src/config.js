'use strict';
/**
 * Strict environment parsing. ALL problems are collected and reported together, and the bot refuses
 * to start on any of them (fail fast, never run half-configured with a private key).
 */
const address = require('./tron/address');

class ConfigError extends Error {
  constructor(problems) {
    super('Invalid configuration:\n - ' + problems.join('\n - '));
    this.problems = problems;
  }
}

function parseConfig(env = process.env) {
  const problems = [];
  const str = (k, d = '') => (env[k] === undefined || env[k] === '' ? d : String(env[k]).trim());
  const int = (k, d, min, max) => {
    const raw = str(k, '');
    if (raw === '') return d;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) {
      problems.push(`${k} must be an integer between ${min} and ${max} (got "${raw}")`);
      return d;
    }
    return n;
  };
  const bool = (k, d) => {
    const raw = str(k, '').toLowerCase();
    if (raw === '') return d;
    if (['true', '1', 'yes'].includes(raw)) return true;
    if (['false', '0', 'no'].includes(raw)) return false;
    problems.push(`${k} must be true or false`);
    return d;
  };

  // ---- wallet ----
  let privateKey = '';
  let sourceAddress = '';
  try {
    privateKey = address.normalizePrivateKey(str('PRIVATE_KEY'));
    sourceAddress = address.fromPrivateKey(privateKey);
  } catch (e) {
    problems.push(`PRIVATE_KEY: ${e.message}`);
  }
  const destinationAddress = str('DESTINATION_ADDRESS');
  if (!address.isValidAddress(destinationAddress)) {
    problems.push('DESTINATION_ADDRESS must be a valid TRON address (starts with T)');
  } else if (sourceAddress && destinationAddress === sourceAddress) {
    problems.push('DESTINATION_ADDRESS must differ from the source wallet address');
  }

  // ---- token ----
  const tokenMode = str('TOKEN_MODE', '').toLowerCase();
  if (!['trc10', 'trc20'].includes(tokenMode)) problems.push('TOKEN_MODE must be "trc10" or "trc20"');
  const trc10TokenId = str('TRC10_TOKEN_ID', '1002000');
  if (tokenMode === 'trc10' && !/^\d{1,18}$/.test(trc10TokenId)) problems.push('TRC10_TOKEN_ID must be numeric');
  const trc20Contract = str('TRC20_CONTRACT');
  if (tokenMode === 'trc20' && !address.isValidAddress(trc20Contract)) {
    problems.push('TRC20_CONTRACT must be a valid TRON contract address when TOKEN_MODE=trc20');
  }
  const expectedSymbol = str('EXPECTED_SYMBOL', 'BTT').toUpperCase();

  // ---- nodes ----
  const trongridKey = str('TRONGRID_API_KEY');
  const seen = new Set();
  const nodes = [];
  for (const entry of str('TRON_NODES', 'https://api.trongrid.io').split(',')) {
    const [rawUrl, key] = entry.trim().split('|');
    if (!rawUrl) continue;
    const url = rawUrl.trim().replace(/\/+$/, '');
    if (!/^https?:\/\/[^\s/]+/i.test(url)) {
      problems.push(`TRON_NODES entry is not an http(s) URL: ${url}`);
      continue;
    }
    if (seen.has(url)) continue;
    seen.add(url);
    const apiKey = (key && key.trim()) || (/trongrid\.io/i.test(url) ? trongridKey : '');
    nodes.push({ url, apiKey: apiKey || '' });
  }
  if (nodes.length === 0) problems.push('TRON_NODES must contain at least one node URL');

  const genesis = str('EXPECTED_GENESIS_BLOCK_ID').toLowerCase();
  if (genesis && !/^[0-9a-f]{64}$/.test(genesis)) problems.push('EXPECTED_GENESIS_BLOCK_ID must be 64 hex chars');

  // ---- tuning ----
  const profile = str('SPEED_PROFILE', 'balanced').toLowerCase();
  const PROFILES = {
    turbo: { fast: 50, lead: 200, nodes: 2, probe: true }, // lowest latency, most requests
    balanced: { fast: 100, lead: 150, nodes: 1, probe: true },
    economy: { fast: 250, lead: 300, nodes: 1, probe: false } // fewest requests (free-tier friendly)
  };
  if (!PROFILES[profile]) problems.push('SPEED_PROFILE must be turbo, balanced or economy');
  const P = PROFILES[profile] || PROFILES.balanced;
  const pollSlowMs = int('POLL_SLOW_MS', 500, 100, 10000);
  const pollFastMs = int('POLL_FAST_MS', P.fast, 20, 5000);
  const pollLeadMs = int('POLL_LEAD_MS', P.lead, 0, 2000);
  const nodesPerTick = int('NODES_PER_TICK', P.nodes, 1, 2);
  const probeEnabled = bool('PROBE_ENABLED', P.probe);
  const blockIntervalMs = int('BLOCK_INTERVAL_MS', 3000, 100, 10000);
  const requestTimeoutMs = int('REQUEST_TIMEOUT_MS', 2500, 500, 15000);
  const hedgeDelayMs = int('HEDGE_DELAY_MS', 250, 50, 5000);
  const watchdogStallMs = int('WATCHDOG_STALL_MS', 20000, 6000, 300000);
  const expirationSeconds = int('EXPIRATION_SECONDS', 60, 15, 600);
  const feeLimitTrx = int('FEE_LIMIT_TRX', 50, 1, 1000);
  const trxLowWarn = int('TRX_LOW_WARN', 5, 0, 100000);
  const defaultQuorum = tokenMode === 'trc20' ? 2 : 1;
  const quorumReads = int('QUORUM_READS', defaultQuorum, 1, 5);
  const quorumGraceMs = int('QUORUM_GRACE_MS', 120, 0, 5000);
  const rpsLimit = int('RPS_LIMIT_PER_NODE', 8, 1, 200);
  const energySafetyPercent = int('ENERGY_SAFETY_PERCENT', 150, 100, 500);
  const defaultEnergyEstimate = int('DEFAULT_ENERGY_ESTIMATE', 130000, 1000, 10000000);
  const skipResourceCheck = bool('SKIP_RESOURCE_CHECK', false);
  const minSweepTokens = str('MIN_SWEEP_TOKENS', '1');
  if (!/^\d+(\.\d+)?$/.test(minSweepTokens)) problems.push('MIN_SWEEP_TOKENS must be a non-negative number');

  // ---- telegram ----
  const telegramToken = str('TELEGRAM_BOT_TOKEN');
  const telegramChatId = str('TELEGRAM_CHAT_ID');
  const telegramPassword = str('TELEGRAM_PASSWORD');
  if (telegramToken) {
    if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(telegramToken)) problems.push('TELEGRAM_BOT_TOKEN format looks invalid');
    if (!/^-?\d+$/.test(telegramChatId)) problems.push('TELEGRAM_CHAT_ID (numeric) is required with TELEGRAM_BOT_TOKEN');
    if (telegramPassword.length < 8) problems.push('TELEGRAM_PASSWORD (min 8 chars) is required with TELEGRAM_BOT_TOKEN');
  }

  if (str('HEALTH_TOKEN') && str('HEALTH_TOKEN').length < 16) problems.push('HEALTH_TOKEN must be at least 16 characters');
  const logLevel = str('LOG_LEVEL', 'info').toLowerCase();
  if (!['debug', 'info', 'warn', 'error'].includes(logLevel)) problems.push('LOG_LEVEL must be debug|info|warn|error');

  if (problems.length) throw new ConfigError(problems);

  return Object.freeze({
    privateKey,
    sourceAddress,
    destinationAddress,
    tokenMode,
    trc10TokenId,
    trc20Contract,
    expectedSymbol,
    nodes,
    expectedGenesis: genesis,
    speedProfile: profile,
    pollSlowMs,
    pollFastMs,
    pollLeadMs,
    nodesPerTick,
    probeEnabled,
    blockIntervalMs,
    requestTimeoutMs,
    hedgeDelayMs,
    watchdogStallMs,
    expirationSeconds,
    feeLimitSun: BigInt(feeLimitTrx) * 1_000_000n,
    trxLowWarnSun: BigInt(trxLowWarn) * 1_000_000n,
    quorumReads,
    quorumGraceMs,
    rpsLimit,
    energySafetyPercent,
    defaultEnergyEstimate,
    skipResourceCheck,
    dataDir: str('DATA_DIR', ''),
    lockDir: str('LOCK_DIR', ''),
    minSweepTokens,
    dryRun: bool('DRY_RUN', false),
    telegram: telegramToken
      ? { token: telegramToken, chatId: telegramChatId, password: telegramPassword }
      : null,
    port: int('PORT', 5000, 1, 65535),
    healthToken: str('HEALTH_TOKEN'),
    logLevel,
    allowRoot: bool('ALLOW_ROOT', false)
  });
}

module.exports = { parseConfig, ConfigError };
