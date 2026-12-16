'use strict';
/**
 * BlockWatcher - finds new TRON blocks as fast as the network allows.
 *
 * TRON has no push/mempool feed on public HTTP nodes, so we poll. Polling is PHASE-LOCKED: TRON produces a block every
 * 3 s on an exact slot grid, so the watcher learns when blocks become visible on ITS nodes (chain timestamp + a learned
 * offset), sleeps without any request until just before the next one is due, then polls fast (tens of ms) until it
 * appears. Detection delay is therefore ~one poll tick instead of ~half a block, with fewer requests.
 *
 * In the fast window a balance probe (see setProbe) runs in PARALLEL with the head poll, so a deposit is noticed the
 * moment the node applies the block, without waiting for the head answer first.
 *
 * Emits: 'block' (head), 'probe' (probe result), 'stall' ({sinceMs}), 'recovered'
 */
const EventEmitter = require('events');

const HEX64 = /^[0-9a-f]{64}$/i;
const ENDPOINTS = ['/wallet/getblock', '/wallet/getnowblock'];
const BLOCK_INTERVAL_MS = 3000;

function parseHead(data) {
  const raw = data?.block_header?.raw_data;
  if (!raw || !HEX64.test(data.blockID || '') || !HEX64.test(raw.parentHash || '')) return null;
  const number = Number(raw.number);
  const timestamp = Number(raw.timestamp);
  if (!Number.isSafeInteger(number) || number <= 0 || !Number.isSafeInteger(timestamp) || timestamp <= 0) return null;
  return { number, id: data.blockID.toLowerCase(), parentId: raw.parentHash.toLowerCase(), timestamp };
}

/**
 * A faulty or malicious node could report a block far in the future. Accepting it would make every honest answer look
 * "stale" forever (the bot would go blind) and would poison the reference block of our transactions.
 * TRON produces at most one block per 3 s slot, so a head is plausible only if the block-number jump fits into the
 * chain-time that passed, and chain-time never runs backwards.
 */
const FUTURE_TOLERANCE_MS = 5 * 60 * 1000;

function plausible(prev, head, nowMs = Date.now(), intervalMs = BLOCK_INTERVAL_MS) {
  if (!prev) return true;
  if (head.number <= prev.number) return true; // stale answers are handled elsewhere
  // a block cannot come from the future (generous tolerance for clock skew); a fully self-consistent fake still fails here
  if (head.timestamp > nowMs + FUTURE_TOLERANCE_MS) return false;
  const slots = (head.timestamp - prev.timestamp) / intervalMs;
  if (head.timestamp < prev.timestamp) return false;
  return head.number - prev.number <= slots + 2;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class BlockWatcher extends EventEmitter {
  constructor({ pool, config, logger, metrics, now = () => Date.now() }) {
    super();
    this.blockIntervalMs = config.blockIntervalMs || BLOCK_INTERVAL_MS;
    this.obsRing = [];
    this.offsetMs = null;
    this.probeFn = null;
    this.probeInFlight = false;
    this.pool = pool;
    this.config = config;
    this.logger = logger;
    this.metrics = metrics;
    this.now = now;
    this.running = false;
    this.head = null;
    this.lastNewBlockAt = 0;
    this.consecutiveErrors = 0;
    this.stalled = false;
    this.endpointIdx = 0;
    this._watchdog = null;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.lastNewBlockAt = this.now();
    this._watchdog = setInterval(() => this._checkStall(), 5000);
    this._watchdog.unref?.();
    this._loop().catch((e) => this.logger.error('watcher loop crashed', { reason: e.message }));
  }

  stop() {
    this.running = false;
    if (this._watchdog) clearInterval(this._watchdog);
  }

  async _fetchOnce(fast) {
    const body = { detail: false };
    const endpoint = ENDPOINTS[this.endpointIdx];
    const call = (path) => {
      const validate = (d) => parseHead(d) !== null;
      const b = path === ENDPOINTS[0] ? body : {};
      if (fast && (this.config.nodesPerTick || 1) > 1 && this.pool.nodes.length > 1) return this.pool.readMany(path, b, 2, { validate, priority: 'low' });
      return this.pool.race(path, b, { validate, priority: 'low' }).then((r) => ({ ok: [r], errors: [] }));
    };
    const safe = (path) =>
      call(path).catch((e) => {
        if (e.kind === 'throttled') throw e;
        return { ok: [], errors: [e] };
      });
    let res = await safe(endpoint);
    if (res.ok.length === 0) {
      // preferred endpoint failed everywhere: switch endpoint and try once more
      const alt = (this.endpointIdx + 1) % ENDPOINTS.length;
      const retry = await safe(ENDPOINTS[alt]).catch(() => ({ ok: [], errors: [] }));
      if (retry.ok.length > 0) {
        this.endpointIdx = alt;
        this.logger.warn('switched head endpoint', { endpoint: ENDPOINTS[alt] });
        res = retry;
      } else {
        throw res.errors[0] || new Error('head fetch failed');
      }
    }
    let best = null;
    for (const r of res.ok) {
      const h = parseHead(r.data);
      if (!plausible(this.head, h, this.now(), this.blockIntervalMs)) {
        this.metrics?.inc('implausible_heads');
        this.logger.warn('ignoring implausible block head from a node', { node: r.node, number: h.number, ours: this.head && this.head.number });
        continue;
      }
      const node = this.pool.nodes.find((n) => n.url === r.url);
      if (node) node.headNumber = h.number;
      if (!best || h.number > best.number) best = h;
    }
    if (!best) {
      if (this.head) return this.head; // nothing believable this round: no news (the stall watchdog covers a permanent case)
      throw new Error('no plausible block head in the answers');
    }
    return best;
  }

  _onHead(head) {
    if (this.head && head.number <= this.head.number) {
      if (head.number < this.head.number) this.metrics?.inc('stale_head_answers');
      return;
    }
    const prev = this.head;
    if (!prev) {
      const skew = Math.abs(this.now() - head.timestamp);
      if (skew > 60_000) this.logger.warn('local clock differs from chain time by more than 60s - check NTP', { skewMs: skew });
    }
    this.head = head;
    this.lastNewBlockAt = this.now();
    this._recordObservation(head);
    if (this.stalled) {
      this.stalled = false;
      this.emit('recovered', { head });
    }
    if (prev && head.number > prev.number + 1) this.metrics?.inc('skipped_blocks', head.number - prev.number - 1);
    this.metrics?.inc('blocks_seen');
    this.emit('block', head);
  }

  setProbe(fn) {
    this.probeFn = fn;
  }

  /** Learn when (local time) a block becomes visible relative to its chain timestamp: lower envelope = propagation + RTT. */
  _recordObservation(head) {
    const obs = this.now() - head.timestamp;
    this.obsRing.push(obs);
    if (this.obsRing.length > 24) this.obsRing.shift();
    if (this.obsRing.length >= 6) {
      const sorted = [...this.obsRing].sort((x, y) => x - y);
      this.offsetMs = sorted[Math.floor(sorted.length * 0.1)]; // 10th percentile: robust against late/missed-slot outliers
    }
  }

  /** Decide what to do right now: sleep (idle), or poll in a given mode. */
  _plan() {
    const now = this.now();
    const interval = this.blockIntervalMs;
    const lead = this.config.pollLeadMs ?? 150;
    if (!this.head || this.offsetMs === null) return { mode: 'calibrate', wait: 0 };
    const since = now - this.lastNewBlockAt;
    // never trust the prediction blindly: overdue -> poll no matter what
    if (since > interval * 1.25) return { mode: 'late', wait: 0, overdue: since - interval };
    const predicted = this.head.timestamp + interval + this.offsetMs;
    const anchor = this.lastNewBlockAt + interval; // observation-based upper bound for the next arrival
    const startAt = Math.min(predicted, anchor) - lead;
    if (now < startAt) return { mode: 'idle', wait: startAt - now };
    return { mode: 'window', wait: 0 };
  }

  _tickDelay(plan) {
    const fast = this.config.pollFastMs;
    if (this.consecutiveErrors > 0) {
      const backoff = Math.min(250 * 2 ** (this.consecutiveErrors - 1), 2000);
      return backoff + Math.floor(Math.random() * 100);
    }
    if (plan.mode === 'calibrate') return Math.max(fast, Math.min(250, this.blockIntervalMs / 4));
    if (plan.mode === 'late') return plan.overdue > 3000 ? Math.max(this.config.pollSlowMs || 500, fast) : Math.max(fast, 200);
    return fast;
  }

  async _loop() {
    while (this.running) {
      const tickStart = this.now();
      const plan = this._plan();
      if (plan.mode === 'idle') {
        await sleep(Math.min(plan.wait, 1000)); // no request at all while no block is due
        continue;
      }
      // balance probe in PARALLEL with the head poll (only near the expected block, never while idle)
      if (this.probeFn && this.config.probeEnabled !== false && plan.mode !== 'calibrate' && !this.probeInFlight) {
        this.probeInFlight = true;
        Promise.resolve()
          .then(() => this.probeFn())
          .then((res) => {
            if (res) this.emit('probe', res);
          })
          .catch((e) => {
            if (e && e.kind !== 'throttled') this.metrics?.inc('probe_errors');
          })
          .finally(() => {
            this.probeInFlight = false;
          });
      }
      try {
        const head = await this._fetchOnce(plan.mode !== 'calibrate');
        this.consecutiveErrors = 0;
        this._onHead(head);
      } catch (e) {
        if (e.kind === 'throttled') {
          await sleep(100); // our own request budget is used up (shared with the hot path): not a node failure
          continue;
        }
        this.consecutiveErrors++;
        const n = this.consecutiveErrors;
        if (n === 1 || n === 5 || n % 20 === 0) this.logger.warn('head fetch failing', { consecutive: n, reason: e.message });
      }
      // FIXED CADENCE: the tick period includes the request time (a 60 ms RTT must not stretch a 100 ms tick to 160 ms)
      const remaining = this._tickDelay(plan) - (this.now() - tickStart);
      await sleep(Math.max(5, remaining));
    }
  }

  _checkStall() {
    const since = this.now() - this.lastNewBlockAt;
    if (since >= this.config.watchdogStallMs && !this.stalled) {
      this.stalled = true;
      this.pool.resetBreakers(); // give every node a fresh chance
      this.logger.error('no new block - watchdog fired', { sinceMs: since });
      this.emit('stall', { sinceMs: since });
    }
  }

  get ageMs() {
    return this.now() - this.lastNewBlockAt;
  }
}

module.exports = { BlockWatcher, parseHead, plausible, BLOCK_INTERVAL_MS };
