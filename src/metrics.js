'use strict';
/** Lightweight in-memory counters and latency summaries (ring buffer, p50/p95). */
class Metrics {
  constructor(sampleSize = 200) {
    this.startedAt = Date.now();
    this.counters = new Map();
    this.samples = new Map();
    this.sampleSize = sampleSize;
  }

  inc(name, by = 1) {
    this.counters.set(name, (this.counters.get(name) || 0) + by);
  }

  observe(name, ms) {
    let arr = this.samples.get(name);
    if (!arr) this.samples.set(name, (arr = []));
    arr.push(ms);
    if (arr.length > this.sampleSize) arr.shift();
  }

  summary(name) {
    const arr = this.samples.get(name);
    if (!arr || arr.length === 0) return null;
    const sorted = [...arr].sort((a, b) => a - b);
    const pick = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
    return {
      count: arr.length,
      avg: Math.round(arr.reduce((a, b) => a + b, 0) / arr.length),
      p50: Math.round(pick(0.5)),
      p95: Math.round(pick(0.95)),
      max: Math.round(sorted[sorted.length - 1])
    };
  }

  snapshot() {
    const counters = Object.fromEntries(this.counters);
    const timings = {};
    for (const k of this.samples.keys()) timings[k] = this.summary(k);
    return { uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000), counters, timings };
  }
}

module.exports = { Metrics };
