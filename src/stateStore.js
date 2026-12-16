'use strict';
/**
 * Durable bot state (atomic JSON writes, serialized, corruption-tolerant).
 * Holds: paused flag, the in-flight transfer (pending), finalization queue, bounded history, totals.
 */
const path = require('path');
const fs = require('fs').promises;
const AtomicFileWriter = require('./fileOperations');

const VERSION = 1;
const HISTORY_LIMIT = 200;

class StateStore {
  constructor({ dir = path.join(process.cwd(), 'data'), logger = null } = {}) {
    this.file = path.join(dir, 'state.json');
    this.dir = dir;
    this.logger = logger;
    this.data = StateStore.empty();
    this._chain = Promise.resolve();
  }

  static empty() {
    return {
      version: VERSION,
      paused: false,
      pending: null, // { txId, hex, amount, createdAt, broadcastAt, expiration, rebroadcasts }
      finalizing: [], // [{ txId, blockNumber, since }]
      history: [], // newest last
      totals: { count: 0, failed: 0, amount: '0' }
    };
  }

  async load() {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    try {
      const parsed = await AtomicFileWriter.readJSON(this.file);
      if (parsed) this.data = { ...StateStore.empty(), ...parsed };
    } catch (e) {
      const backup = `${this.file}.corrupt-${Date.now()}`;
      try {
        await fs.rename(this.file, backup);
      } catch (_) {
        /* ignore */
      }
      this.logger?.error('state file unreadable, starting fresh', { backup, reason: e.message });
      this.data = StateStore.empty();
    }
    return this.data;
  }

  /** Serialized atomic save; never throws into the hot path. */
  save() {
    const snapshot = JSON.stringify(this.data);
    this._chain = this._chain
      .then(() => AtomicFileWriter.writeAtomic(this.file, snapshot))
      .catch((e) => this.logger?.error('state save failed', { reason: e.message }));
    return this._chain;
  }

  get paused() {
    return this.data.paused;
  }

  setPaused(v) {
    this.data.paused = !!v;
    return this.save();
  }

  setPending(p) {
    this.data.pending = p;
    return this.save();
  }

  addHistory(entry) {
    this.data.history.push(entry);
    if (this.data.history.length > HISTORY_LIMIT) this.data.history.splice(0, this.data.history.length - HISTORY_LIMIT);
    if (entry.status === 'failed' || entry.status === 'expired') this.data.totals.failed++;
    if (entry.status === 'confirmed') {
      this.data.totals.count++;
      this.data.totals.amount = (BigInt(this.data.totals.amount) + BigInt(entry.amount)).toString();
    }
    return this.save();
  }

  updateHistory(txId, patch) {
    const h = this.data.history.find((e) => e.txId === txId);
    if (h) Object.assign(h, patch);
    return this.save();
  }
}

module.exports = { StateStore };
