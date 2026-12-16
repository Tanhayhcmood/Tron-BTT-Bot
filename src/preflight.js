'use strict';
/**
 * Preflight - turns every unverified assumption about the TRON HTTP API into an explicit, reported check.
 *   probeCapabilities(): light, runs on every start; marks which nodes support which endpoint
 *   runDeepPreflight():  `npm run preflight`; also exercises signing and the broadcast response format with a
 *                        THROWAWAY key (the transaction is rejected by the node; no funds are involved)
 */
const tx = require('./tron/tx');
const address = require('./tron/address');
const { parseHead } = require('./watcher');
const { classifyBroadcast } = require('./sweeper');
const { formatUnits, formatTrx } = require('./units');

const UNSUPPORTED_STATUS = new Set([404, 405, 501]);

async function probeOne(pool, node, config) {
  const caps = {};
  const t0 = Date.now();
  const tryCall = async (path, body, check) => {
    try {
      return { ok: check(await pool.callNode(node, path, body, 4000)) };
    } catch (e) {
      if (e.kind === 'api') return { ok: check({ Error: e.message }) };
      if (e.kind === 'http' && UNSUPPORTED_STATUS.has(e.status)) return { ok: false, unsupported: true };
      return { ok: undefined, error: e.message }; // network trouble: capability unknown, do not exclude the node
    }
  };
  const head = (await tryCall('/wallet/getblock', { detail: false }, (d) => parseHead(d) !== null))
  const headAlt = head.ok ? head : await tryCall('/wallet/getnowblock', {}, (d) => parseHead(d) !== null);
  caps.head = headAlt.ok;
  // an invalid payload proves the endpoint exists without being able to do anything
  const bc = await tryCall('/wallet/broadcasthex', { transaction: '0a00' }, (d) => d && (d.result === false || typeof d.code === 'string' || typeof d.Error === 'string'));
  caps.broadcast = bc.ok;
  const sol = await tryCall('/walletsolidity/getnowblock', {}, (d) => parseHead(d) !== null);
  caps.solidity = sol.ok;
  if (config.tokenMode === 'trc20') {
    const c = await tryCall(
      '/wallet/triggerconstantcontract',
      { owner_address: config.sourceAddress, contract_address: config.trc20Contract, function_selector: 'decimals()', parameter: '', visible: true },
      (d) => d && d.result && d.result.result === true && Array.isArray(d.constant_result)
    );
    caps.constant = c.ok;
  }
  pool.setCaps(node.url, caps);
  pool.clearFailures(node.url); // a 404 on an optional endpoint is a capability, not a node failure
  return { node: node.label, caps, ms: Date.now() - t0 };
}

async function probeCapabilities({ pool, config, logger }) {
  const out = await Promise.all(pool.nodes.map((n) => probeOne(pool, n, config)));
  for (const r of out) {
    const bad = Object.entries(r.caps).filter(([, v]) => v === false).map(([k]) => k);
    if (bad.length) logger.warn('node lacks endpoints', { node: r.node, missing: bad });
  }
  const canBroadcast = out.filter((r) => r.caps.broadcast !== false).length;
  if (canBroadcast === 0) throw new Error('No configured node supports /wallet/broadcasthex - cannot send transactions. Add a TronGrid-compatible node.');
  return out;
}

/** Returns [{ name, status: 'ok'|'warn'|'fail', detail }] */
async function runDeepPreflight({ pool, config, adapter, oracle, verifyNetwork, logger }) {
  const report = [];
  const add = (name, status, detail) => report.push({ name, status, detail });
  const guard = async (name, fn) => {
    try {
      await fn();
    } catch (e) {
      add(name, 'fail', String(e.message).slice(0, 300));
    }
  };

  await guard('network (genesis agreement)', async () => {
    const g = await verifyNetwork({ pool, config, logger });
    add('network (genesis agreement)', 'ok', `genesis ${g.slice(0, 16)}… on ${pool.nodes.length} node(s)`);
  });

  await guard('node capabilities', async () => {
    const caps = await probeCapabilities({ pool, config, logger });
    for (const r of caps) {
      const missing = Object.entries(r.caps).filter(([, v]) => v === false).map(([k]) => k);
      const unknown = Object.entries(r.caps).filter(([, v]) => v === undefined).map(([k]) => k);
      add(`node ${r.node}`, missing.length ? 'warn' : unknown.length ? 'warn' : 'ok',
        `head=${r.caps.head} broadcasthex=${r.caps.broadcast} solidity=${r.caps.solidity}${config.tokenMode === 'trc20' ? ` constant=${r.caps.constant}` : ''} (${r.ms}ms)`);
    }
  });

  await guard('token identity', async () => {
    await adapter.init();
    add('token identity', 'ok', `${adapter.mode.toUpperCase()} ${adapter.symbol}, ${adapter.decimals} decimals`);
  });

  let bal = null;
  await guard('balance read', async () => {
    bal = await adapter.readBalances(config.quorumReads);
    add('balance read', 'ok', `${formatUnits(bal.token, adapter.decimals)} ${adapter.symbol}, ${formatTrx(bal.trx)} TRX, ${bal.nodes.length} node(s)${bal.accountExists ? '' : ', account NOT activated'}`);
  });

  await guard('resources / energy', async () => {
    await oracle.refreshAll(bal ? bal.token : 0n);
    const s = oracle.state;
    const est = s.estimateEnergy ? `${s.estimateEnergy} (simulated)` : s.estimateError ? `unavailable: ${s.estimateError}` : 'unavailable (balance is 0)';
    add('resources / energy', s.estimateEnergy || adapter.mode === 'trc10' ? 'ok' : 'warn',
      `energyFee=${s.energyFeeSun} sun, bandwidth available=${s.bandwidthAvailable}, energy available=${s.energyAvailable}, transfer energy=${est}`);
    const a = oracle.assess({ trxSun: bal ? bal.trx : 0n, txBytes: 270 });
    add('can the wallet pay for a transfer?', a.ok ? 'ok' : 'warn', a.ok ? `needs ~${a.detail.needTrx} TRX, has ${a.detail.haveTrx}` : a.reason);
  });

  await guard('local sign + verify', async () => {
    const { ethers } = require('ethers');
    const key = ethers.Wallet.createRandom().privateKey.slice(2);
    const owner = address.fromPrivateKey(key);
    const head = await pool.race('/wallet/getnowblock', {}, { validate: (d) => parseHead(d) !== null });
    const h = parseHead(head.data);
    const intent =
      config.tokenMode === 'trc10'
        ? { mode: 'trc10', owner, to: config.destinationAddress, amount: 1n, assetId: config.trc10TokenId }
        : { mode: 'trc20', owner, to: config.destinationAddress, amount: 1n, contract: config.trc20Contract, feeLimit: config.feeLimitSun };
    const built = tx.buildSweep(intent, h, { expirationSeconds: config.expirationSeconds });
    const sig = tx.signTxId(built.txId, key);
    const hex = tx.buildSignedHex(built.rawData, sig);
    add('local sign + verify', 'ok', `built, self-verified and signed a ${hex.length / 2}-byte transaction`);

    // The node must PARSE our bytes and answer in the format we expect. The throwaway account holds nothing,
    // so the node rejects it - that rejection is exactly what we want to see (and it can never move funds).
    const results = await pool.all('/wallet/broadcasthex', { transaction: hex }, { capability: 'broadcast' });
    for (const r of results) {
      const v = classifyBroadcast(r);
      if (v.accepted) add(`broadcast probe ${r.node}`, 'warn', 'node ACCEPTED a transaction from an empty throwaway wallet (unexpected but harmless)');
      else if (v.kind === 'network') add(`broadcast probe ${r.node}`, 'warn', `no answer: ${v.reason}`);
      else if (/sig/i.test(`${v.code} ${v.reason}`)) add(`broadcast probe ${r.node}`, 'fail', `SIGNATURE REJECTED: ${v.code} ${v.reason}`);
      else add(`broadcast probe ${r.node}`, 'ok', `node parsed the tx and rejected it as expected: ${v.code || v.kind} - ${String(v.reason).slice(0, 120)}`);
    }
  });

  return report;
}

module.exports = { probeCapabilities, runDeepPreflight };
