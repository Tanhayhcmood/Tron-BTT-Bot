'use strict';
/**
 * Sweeper - the transfer engine.
 *
 * On every new block:   reconcile in-flight tx  ->  read balance  ->  build+verify+sign locally  ->  broadcast to ALL nodes.
 * Safety rules:
 *   - one cycle at a time (re-entrancy guard, latest block wins)
 *   - a transfer in flight blocks new transfers until it is confirmed, failed or expired (no double sends)
 *   - every transaction is decoded and compared with the intent before it is signed
 *   - balances for TRC-20 are read from several nodes and the LOWEST value is used (never over-send)
 *   - hot path has no database/Telegram awaits; persistence and notifications run in the background
 */
const EventEmitter = require('events');
const tx = require('./tron/tx');
const { parseUnits, formatUnits } = require('./units');

const TRANSIENT_CODES = new Set(['SERVER_BUSY', 'TAPOS_ERROR', 'TRANSACTION_EXPIRATION_ERROR', 'OTHER_ERROR']);
const FINALIZE_GIVE_UP_MS = 10 * 60 * 1000;
const ALERT_COOLDOWN_MS = 5 * 60 * 1000;
const EXPIRY_MARGIN_MS = 9000; // 3 blocks of slack after expiration before declaring a tx dead
const MAX_ONCHAIN_FAILURES = 5; // consecutive on-chain failures burn fees: auto-pause after this many

function decodeNodeMessage(m) {
  if (typeof m !== 'string') return '';
  if (/^(?:[0-9a-fA-F]{2})+$/.test(m)) {
    const s = Buffer.from(m, 'hex').toString('utf8');
    if (/^[\x20-\x7e\s]+$/.test(s)) return s;
  }
  return m;
}

/** Turn one node's broadcast answer into a uniform verdict. */
function classifyBroadcast(item) {
  if (!item.ok) return { node: item.node, accepted: false, kind: 'network', reason: item.error.message };
  const d = item.data;
  if (d.result === true || d.code === 'SUCCESS') return { node: item.node, accepted: true };
  const code = d.code || 'UNKNOWN';
  const reason = decodeNodeMessage(d.message) || code;
  if (code === 'DUP_TRANSACTION_ERROR') return { node: item.node, accepted: true, duplicate: true };
  const low = reason.toLowerCase();
  let kind = 'rejected';
  if (code === 'BANDWITH_ERROR' || low.includes('resource insufficient') || low.includes('bandwidth')) kind = 'insufficient_resources';
  else if (low.includes('balance is not sufficient') || low.includes('assetbalance')) kind = 'stale_balance';
  else if (code === 'TAPOS_ERROR') kind = 'tapos';
  else if (code === 'TRANSACTION_EXPIRATION_ERROR') kind = 'expired';
  else if (code === 'SERVER_BUSY') kind = 'busy';
  return { node: item.node, accepted: false, kind, code, reason, transient: TRANSIENT_CODES.has(code) };
}

class Sweeper extends EventEmitter {
  constructor({ config, pool, adapter, state, watcher, notifier, logger, metrics, oracle = null, now = () => Date.now(), signer = tx.signTxId }) {
    super();
    this.config = config;
    this.pool = pool;
    this.adapter = adapter;
    this.state = state;
    this.watcher = watcher;
    this.notifier = notifier;
    this.logger = logger;
    this.metrics = metrics;
    this.now = now;
    this.signer = signer;
    this.oracle = oracle;

    this.busy = false;
    this.rerun = false;
    this.failures = 0;
    this.skipBlocks = 0;
    this.lastAlertAt = new Map();
    this.lastBalances = null;
    this.minSweep = 0n; // set in init() once decimals are known
    this.holdUntil = 0; // fast-path (probe) attempts are paused until this time after a failure / dry run / resource block
  }

  init() {
    this.minSweep = parseUnits(this.config.minSweepTokens, this.adapter.decimals);
    if (this.minSweep <= 0n) this.minSweep = 1n; // never sweep literally zero
  }

  /* ------------------------------------------------------------------ */
  /* entry points                                                        */
  /* ------------------------------------------------------------------ */

  async onBlock() {
    if (this.busy) {
      this.rerun = true;
      return;
    }
    this.busy = true;
    try {
      do {
        this.rerun = false;
        await this._cycle({ manual: false });
      } while (this.rerun);
    } catch (e) {
      this.metrics.inc('cycle_errors');
      this.logger.error('cycle failed', { reason: e.message });
    } finally {
      this.busy = false;
    }
  }

  /** Manual immediate sweep (Telegram /emergency). Ignores pause and the dust threshold. */
  async sweepNow() {
    if (this.busy) throw new Error('A cycle is already running, try again in a few seconds');
    this.busy = true;
    try {
      return await this._cycle({ manual: true });
    } finally {
      this.busy = false;
    }
  }

  /**
   * Probe function handed to the watcher: a cheap balance read that runs IN PARALLEL with the head poll during the
   * fast window. Returns null when there is nothing to look for (transfer in flight, paused, backing off).
   */
  makeProbe() {
    return async () => {
      if (this.busy || this.pending || this.state.paused || this.skipBlocks > 0 || this.now() < this.holdUntil) return null;
      const startedAt = this.now();
      const bal = await this.adapter.readBalances(1, { minHead: this.watcher.head ? this.watcher.head.number : 0 });
      return { ...bal, startedAt };
    };
  }

  /** A probe answer is only usable if its node already reflects our last confirmed transfer (no stale-high balance). */
  _probeFresh(res) {
    const min = this.lastConfirmedBlock || 0;
    if (!min || !res.urls || res.urls.length === 0 || !this.pool.headOf) return true;
    return res.urls.every((u) => this.pool.headOf(u) >= min);
  }

  /** FAST PATH: a deposit was seen by the probe - sweep immediately, using that balance (no second read). */
  async onProbe(res) {
    if (this.busy || this.pending || this.state.paused || this.skipBlocks > 0 || this.now() < this.holdUntil) return;
    if (!res || res.token < this.minSweep) return;
    if (!this._probeFresh(res)) {
      this.metrics.inc('probe_stale');
      return;
    }
    this.busy = true;
    try {
      this.metrics.inc('probe_cycles');
      await this._cycle({ manual: false, prefetched: res });
    } catch (e) {
      this.metrics.inc('cycle_errors');
      this.logger.error('probe cycle failed', { reason: e.message });
    } finally {
      this.busy = false;
    }
  }

  get pending() {
    return this.state.data.pending;
  }

  /* ------------------------------------------------------------------ */
  /* one cycle                                                           */
  /* ------------------------------------------------------------------ */

  async _cycle({ manual, prefetched = null }) {
    const detectedAt = prefetched ? prefetched.startedAt : this.now();
    const outcome = await this._reconcile();
    this._finalizeSoon(); // background: a slow solidity endpoint must never delay a sweep
    if (this.pending) return { status: 'pending' };
    // A failed transfer has already set its back-off. After a CONFIRMED one we continue straight to the balance read:
    // balances are read from nodes that reached the current head (see minHead), so a new deposit that arrived in the same
    // block is not delayed by a whole block (3 s) and a lagging node's stale balance is not used.
    if (outcome === 'failed') return { status: outcome };
    if (this.state.paused && !manual) return { status: 'paused' };
    if (this.skipBlocks > 0 && !manual) {
      this.skipBlocks--;
      return { status: 'backoff' };
    }

    const bal = prefetched || (await this.adapter.readBalances(this.config.quorumReads, { minHead: this.watcher.head ? this.watcher.head.number : 0 }));
    this.lastBalances = { ...bal, at: this.now() };
    if (!prefetched) this.metrics.observe('balance_read_ms', this.now() - detectedAt);
    if (bal.degraded) this.metrics.inc('degraded_reads');
    this._maybeWarnLowTrx(bal);
    this.oracle?.maybeRefresh(bal.token); // background, never awaited

    const threshold = manual ? 1n : this.minSweep;
    if (bal.token < threshold) return { status: 'idle', balance: bal.token };

    const head = this.watcher.head;
    if (!head) throw new Error('No block head available yet');
    return this._sweep(bal, head, detectedAt, manual);
  }

  /* ------------------------------------------------------------------ */
  /* sweep                                                               */
  /* ------------------------------------------------------------------ */

  async _sweep(bal, head, detectedAt, manual) {
    const amount = bal.token;
    const intent = this.adapter.intent(amount, this.config.destinationAddress);
    const built = tx.buildSweep(intent, head, { expirationSeconds: this.config.expirationSeconds });
    const signature = this.signer(built.txId, this.config.privateKey);
    const hex = tx.buildSignedHex(built.rawData, signature);
    const info = {
      txId: built.txId,
      amount: amount.toString(),
      amountText: formatUnits(amount, this.adapter.decimals),
      symbol: this.adapter.symbol,
      manual,
      degraded: bal.degraded
    };

    // Pre-flight: never broadcast a transfer the wallet cannot pay for (a failed TRC-20 call still burns fees).
    const txBytes = hex.length / 2;
    if (this.oracle && !this.config.skipResourceCheck) {
      const a = this.oracle.assess({ trxSun: bal.trx, txBytes });
      if (!a.ok) {
        if (!manual) {
          this.metrics.inc('resource_blocked');
          this.holdUntil = this.now() + 1000; // re-check once per second, not on every 100 ms probe tick
          this.logger.warn('transfer blocked by resource pre-check', { reason: a.reason, ...a.detail });
          this._alertOnce('insufficient_resources', () =>
            this.notifier.send('insufficient_resources', { ...info, reason: a.reason, detail: a.detail })
          );
          return { status: 'insufficient_resources', reason: a.reason };
        }
        this.logger.warn('manual sweep: resource pre-check failed, sending anyway', { reason: a.reason });
      }
    }

    if (this.config.dryRun) {
      this.holdUntil = this.now() + 60_000; // nothing is ever sent, so the balance stays: do not repeat the dry run every tick
      if (this.lastDryRunAmount !== info.amount) {
        this.lastDryRunAmount = info.amount;
        this.logger.info('DRY_RUN: transfer built and verified, not broadcast', info);
        this.notifier.send('dry_run', info);
      }
      return { status: 'dry_run', ...info };
    }

    const sentAt = this.now();
    const bc = this.pool.broadcastRace('/wallet/broadcasthex', { transaction: hex }, (item) => classifyBroadcast(item).accepted);
    const first = await bc.first; // resolves the moment ONE node accepts - slow/dead nodes cannot delay us
    this.metrics.observe('broadcast_ms', this.now() - sentAt);
    this.metrics.observe('detect_to_broadcast_ms', this.now() - detectedAt);

    if (first.early) {
      this.staleStreak = 0;
      const pending = {
        txId: built.txId,
        hex,
        amount: info.amount,
        symbol: info.symbol,
        createdAt: sentAt,
        expiration: built.expiration,
        rebroadcasts: 0,
        blocksWaited: 0
      };
      this.state.setPending(pending); // background save
      this.metrics.inc('broadcast_ok');
      const latencyMs = this.now() - detectedAt;
      this.logger.info('transfer broadcast', { ...info, firstAcceptBy: first.item.node, latencyMs });
      this.notifier.send('sweep_sent', { ...info, acceptedBy: 1, nodes: this.pool.nodes.length, latencyMs });
      // the rest of the answers are collected in the background (stats only)
      bc.all
        .then((results) => {
          const n = results.filter((i) => classifyBroadcast(i).accepted).length;
          this.metrics.inc('broadcast_accepting_nodes', n);
          this.logger.debug('broadcast fully settled', { accepted: n, of: results.length });
        })
        .catch(() => {});
      return { status: 'sent', ...info };
    }

    const verdicts = first.results.map(classifyBroadcast);
    return this._handleBroadcastFailure(verdicts, info);
  }

  _handleBroadcastFailure(verdicts, info) {
    const kinds = new Set(verdicts.map((v) => v.kind));
    const reason = verdicts.map((v) => `${v.node}: ${v.reason || v.kind}`).join(' | ');
    this.metrics.inc('broadcast_failed');

    // A lagging node showed an old balance right after a previous sweep: harmless, just retry next block.
    if ([...kinds].every((k) => k === 'stale_balance')) {
      this.staleStreak = (this.staleStreak || 0) + 1;
      if (this.staleStreak < 4) {
        this.holdUntil = this.now() + 400;
        this.logger.info('stale balance read (previous sweep not yet visible), will re-check', { reason, streak: this.staleStreak });
        return { status: 'stale_balance' };
      }
      // persisting for several blocks: not a lagging-node artefact but a real problem (never loop silently)
      this.logger.error('balance rejection persists across blocks', { streak: this.staleStreak, reason });
    } else {
      this.staleStreak = 0;
    }

    this.failures++;
    const transient = verdicts.every((v) => v.transient || v.kind === 'network' || v.kind === 'busy' || v.kind === 'tapos' || v.kind === 'expired');
    this.skipBlocks = transient ? 0 : Math.min(2 ** (this.failures - 1) - 1, 10);
    this.holdUntil = this.now() + Math.min(300 * 2 ** (this.failures - 1), 5000); // time-based back-off for the 100 ms fast path
    this.logger.error('broadcast failed on all nodes', { ...info, kinds: [...kinds], failures: this.failures, reason });

    const kind = kinds.has('insufficient_resources') ? 'insufficient_resources' : 'broadcast_failed';
    this._alertOnce(kind, () => this.notifier.send(kind, { ...info, reason, failures: this.failures }));
    return { status: 'failed', kinds: [...kinds] };
  }

  /* ------------------------------------------------------------------ */
  /* in-flight transaction tracking                                      */
  /* ------------------------------------------------------------------ */

  _evaluateInfo(info) {
    // Not yet in a block: gettransactioninfobyid answers {}
    if (!info || !info.id) return { found: false };
    const failedTop = info.result === 'FAILED';
    const receiptResult = info.receipt?.result;
    const failedReceipt = receiptResult !== undefined && receiptResult !== 'SUCCESS';
    if (failedTop || failedReceipt) {
      return {
        found: true,
        success: false,
        reason: decodeNodeMessage(info.resMessage) || receiptResult || 'FAILED',
        blockNumber: info.blockNumber,
        feeSun: BigInt(info.fee ?? 0)
      };
    }
    return { found: true, success: true, blockNumber: info.blockNumber, feeSun: BigInt(info.fee ?? 0), receipt: info.receipt };
  }

  /** strong=true asks EVERY node (used before declaring a transaction dead). */
  async _lookup(txId, strong) {
    if (!strong) {
      const { data } = await this.pool.race('/wallet/gettransactioninfobyid', { value: txId });
      return data;
    }
    const results = await this.pool.all('/wallet/gettransactioninfobyid', { value: txId });
    const hit = results.find((r) => r.ok && r.data && r.data.id);
    if (hit) return hit.data;
    if (results.every((r) => !r.ok)) throw new Error('no node could answer');
    return {};
  }

  /** Returns 'confirmed' | 'failed' | 'expired' | null (still pending / nothing to do). */
  async _reconcile() {
    const p = this.pending;
    if (!p) return null;

    let verdict;
    let expired = false;
    try {
      verdict = this._evaluateInfo(await this._lookup(p.txId, false));
      if (!verdict.found) {
        const head = this.watcher.head;
        expired = !!head && head.timestamp > p.expiration + EXPIRY_MARGIN_MS;
        // never declare a tx dead on the word of a single (possibly lagging) node
        if (expired) verdict = this._evaluateInfo(await this._lookup(p.txId, true));
      }
    } catch (e) {
      this.logger.warn('could not query transaction status, keeping it pending', { txId: p.txId, reason: e.message });
      return null;
    }
    const amountText = formatUnits(BigInt(p.amount), this.adapter.decimals);

    if (verdict.found) {
      const entry = {
        txId: p.txId,
        amount: p.amount,
        symbol: p.symbol,
        at: this.now(),
        blockNumber: verdict.blockNumber,
        feeSun: verdict.feeSun.toString(),
        status: verdict.success ? 'confirmed' : 'failed',
        reason: verdict.reason
      };
      this.state.data.pending = null;
      this.state.addHistory(entry);
      if (verdict.success) {
        this.state.data.finalizing.push({ txId: p.txId, blockNumber: verdict.blockNumber, since: this.now() });
        this.failures = 0;
        this.skipBlocks = 0;
        this.lastConfirmedBlock = Number(verdict.blockNumber) || this.lastConfirmedBlock || 0;
        if (this.oracle) {
          this.oracle.s.resourcesAt = 0; // re-read soon
          this.oracle.noteConsumed(verdict.receipt); // ...and meanwhile do not over-estimate what is left
        }
        this.metrics.inc('transfers_confirmed');
        this.notifier.send('sweep_confirmed', { ...entry, amountText });
        return 'confirmed';
      }
      this.failures++;
      this.skipBlocks = Math.min(2 ** (this.failures - 1) - 1, 10);
      this.metrics.inc('transfers_failed_onchain');
      this.logger.error('transfer failed on-chain', entry);
      this.notifier.send('sweep_failed', { ...entry, amountText });
      if (this.failures >= MAX_ONCHAIN_FAILURES) {
        this.state.setPaused(true);
        this.logger.error('auto-paused after repeated on-chain failures');
        this.notifier.send('broadcast_failed', {
          amountText,
          symbol: p.symbol,
          reason: `AUTO-PAUSED after ${this.failures} consecutive on-chain failures (each one burns fees). Fix the cause, then /resume.`,
          failures: this.failures
        });
      }
      return 'failed';
    }

    if (expired) {
      const entry = { txId: p.txId, amount: p.amount, symbol: p.symbol, at: this.now(), status: 'expired' };
      this.state.data.pending = null;
      this.state.addHistory(entry);
      this.metrics.inc('transfers_expired');
      this.logger.warn('transfer expired without inclusion, will re-sweep', entry);
      this.notifier.send('sweep_expired', { ...entry, amountText });
      return 'expired';
    }

    p.blocksWaited = (p.blocksWaited || 0) + 1;
    if (p.blocksWaited % 2 === 0) {
      // idempotent: same signed bytes, same txId. Helps if a node dropped it from its pool.
      p.rebroadcasts = (p.rebroadcasts || 0) + 1;
      this.pool.all('/wallet/broadcasthex', { transaction: p.hex }, { capability: 'broadcast' }).catch(() => {});
      this.metrics.inc('rebroadcasts');
    }
    return null;
  }

  _finalizeSoon() {
    if (this.finBusy || !this.state.data.finalizing || this.state.data.finalizing.length === 0) return;
    this.finBusy = true;
    this._checkFinalization()
      .catch((e) => this.logger.warn('finalization check failed', { reason: e.message }))
      .finally(() => {
        this.finBusy = false;
      });
  }

  async _checkFinalization() {
    const list = this.state.data.finalizing;
    if (!list || list.length === 0) return;
    for (const item of [...list]) {
      let done = false;
      const solidityCapable = this.pool.nodes.some((n) => n.caps?.solidity !== false);
      if (solidityCapable) {
        try {
          const { data } = await this.pool.race('/walletsolidity/gettransactioninfobyid', { value: item.txId }, { capability: 'solidity', priority: 'low' });
          done = !!data.id;
        } catch (_) {
          /* temporarily unavailable: retried next block, bounded by the give-up timer */
        }
      }
      if (done) {
        list.splice(list.indexOf(item), 1);
        this.state.updateHistory(item.txId, { finalized: true });
        this.notifier.send('sweep_finalized', { txId: item.txId, blockNumber: item.blockNumber });
      } else if (this.now() - item.since > FINALIZE_GIVE_UP_MS) {
        list.splice(list.indexOf(item), 1);
        this.state.updateHistory(item.txId, { finalized: 'unknown' });
        this.logger.warn('could not confirm finalization (solidity node unavailable?)', { txId: item.txId });
      }
    }
    this.state.save();
  }

  /* ------------------------------------------------------------------ */
  /* alerts                                                              */
  /* ------------------------------------------------------------------ */

  _alertOnce(key, fn, cooldownMs = ALERT_COOLDOWN_MS) {
    const last = this.lastAlertAt.get(key) || 0;
    if (this.now() - last < cooldownMs) return;
    this.lastAlertAt.set(key, this.now());
    fn();
  }

  _maybeWarnLowTrx(bal) {
    if (bal.trx < this.config.trxLowWarnSun) {
      this._alertOnce('low_trx', () => this.notifier.send('low_trx', { trxSun: bal.trx.toString() }), 6 * 60 * 60 * 1000);
    }
  }
}

module.exports = { Sweeper, classifyBroadcast, decodeNodeMessage };
