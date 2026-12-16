'use strict';
/**
 * ResourceOracle - answers, WITHOUT touching the network on the hot path, "can the source wallet pay for this transfer?".
 *
 * TRON charges Bandwidth (every tx) and Energy (TRC-20 calls). Whatever the wallet lacks is burned from its TRX balance.
 * A TRC-20 transfer that runs out of TRX/energy FAILS ON-CHAIN and still burns fees, so we refuse to broadcast
 * unless the cached numbers say it will succeed. The cache is refreshed in the background (low priority).
 */
const { formatTrx } = require('./units');

const REFRESH_RESOURCES_MS = 15_000;
const REFRESH_PARAMS_MS = 10 * 60_000;
const REFRESH_ESTIMATE_MS = 5 * 60_000;

class ResourceOracle {
  constructor({ pool, adapter, config, logger, now = () => Date.now() }) {
    this.pool = pool;
    this.adapter = adapter;
    this.config = config;
    this.logger = logger;
    this.now = now;
    this.s = {
      energyFeeSun: 420,
      bandwidthFeeSun: 1000,
      energyAvailable: 0,
      bandwidthAvailable: 0,
      estimateEnergy: null,
      estimateAt: 0,
      estimateError: '',
      resourcesAt: 0,
      paramsAt: 0
    };
    this.inflight = new Set();
  }

  get state() {
    return { ...this.s };
  }

  async refreshChainParams() {
    const { data } = await this.pool.race('/wallet/getchainparameters', {}, { priority: 'low' });
    const get = (k) => Number((data.chainParameter || []).find((p) => p.key === k)?.value);
    const energyFee = get('getEnergyFee');
    const txFee = get('getTransactionFee');
    if (Number.isFinite(energyFee) && energyFee > 0) this.s.energyFeeSun = energyFee;
    if (Number.isFinite(txFee) && txFee > 0) this.s.bandwidthFeeSun = txFee;
    this.s.paramsAt = this.now();
  }

  async refreshResources() {
    const { data } = await this.pool.race('/wallet/getaccountresource', { address: this.config.sourceAddress, visible: true }, { priority: 'low' });
    const n = (v) => Math.max(0, Number(v || 0));
    this.s.energyAvailable = Math.max(0, n(data.EnergyLimit) - n(data.EnergyUsed));
    this.s.bandwidthAvailable = Math.max(0, n(data.freeNetLimit) - n(data.freeNetUsed)) + Math.max(0, n(data.NetLimit) - n(data.NetUsed));
    this.s.resourcesAt = this.now();
  }

  /** Right after a confirmed transfer the cached 'available' numbers are too high: deduct what it used. */
  noteConsumed(receipt) {
    if (!receipt) return;
    const n = (v) => Math.max(0, Number(v || 0));
    this.s.energyAvailable = Math.max(0, this.s.energyAvailable - n(receipt.energy_usage));
    this.s.bandwidthAvailable = Math.max(0, this.s.bandwidthAvailable - n(receipt.net_usage));
  }

  async refreshEstimate(amount) {
    if (this.adapter.mode !== 'trc20' || BigInt(amount) <= 0n) return;
    const sim = await this.adapter.simulateTransfer(this.config.destinationAddress, amount);
    if (sim.ok && sim.energy > 0) {
      this.s.estimateEnergy = sim.energy;
      this.s.estimateError = '';
    } else {
      this.s.estimateError = sim.reason || 'no energy figure returned';
    }
    this.s.estimateAt = this.now();
  }

  /** Fire-and-forget refresh; never throws, never runs twice at once. */
  maybeRefresh(tokenBalance = 0n) {
    const t = this.now();
    const jobs = [];
    if (t - this.s.resourcesAt > REFRESH_RESOURCES_MS) jobs.push(['resources', () => this.refreshResources()]);
    if (t - this.s.paramsAt > REFRESH_PARAMS_MS) jobs.push(['params', () => this.refreshChainParams()]);
    if (this.adapter.mode === 'trc20' && tokenBalance > 0n && t - this.s.estimateAt > REFRESH_ESTIMATE_MS) {
      jobs.push(['estimate', () => this.refreshEstimate(tokenBalance)]);
    }
    for (const [name, fn] of jobs) {
      if (this.inflight.has(name)) continue;
      this.inflight.add(name);
      fn()
        .catch((e) => {
          if (e.kind !== 'throttled') this.logger?.warn(`resource refresh (${name}) failed`, { reason: e.message });
        })
        .finally(() => this.inflight.delete(name));
    }
  }

  async refreshAll(tokenBalance = 0n) {
    await Promise.allSettled([this.refreshChainParams(), this.refreshResources()]);
    await this.refreshEstimate(tokenBalance).catch(() => {});
  }

  /**
   * assess({ trxSun, txBytes }) -> { ok, needSun, reason, detail }
   * Pure arithmetic on cached numbers (microseconds).
   */
  assess({ trxSun, txBytes }) {
    const s = this.s;
    const trx = BigInt(trxSun);
    const feeLimit = BigInt(this.config.feeLimitSun);

    let energyNeeded = 0;
    let energySource = 'n/a';
    if (this.adapter.mode === 'trc20') {
      energyNeeded = s.estimateEnergy ?? this.config.defaultEnergyEstimate;
      energySource = s.estimateEnergy ? 'simulated' : 'default estimate';
      energyNeeded = Math.ceil((energyNeeded * this.config.energySafetyPercent) / 100);
    }
    const energyShort = Math.max(0, energyNeeded - s.energyAvailable);
    const energyBurn = BigInt(energyShort) * BigInt(s.energyFeeSun);
    const bwShort = Math.max(0, txBytes - s.bandwidthAvailable);
    const bwBurn = (BigInt(bwShort) * BigInt(s.bandwidthFeeSun) * 120n) / 100n; // +20% margin

    const needSun = energyBurn + bwBurn;
    const detail = {
      energyNeeded,
      energyAvailable: s.energyAvailable,
      energySource,
      energyBurnTrx: formatTrx(energyBurn),
      bandwidthNeeded: txBytes,
      bandwidthAvailable: s.bandwidthAvailable,
      bandwidthBurnTrx: formatTrx(bwBurn),
      needTrx: formatTrx(needSun),
      haveTrx: formatTrx(trx)
    };
    if (this.adapter.mode === 'trc20' && energyBurn > feeLimit) {
      return { ok: false, needSun, detail, reason: `energy burn (${formatTrx(energyBurn)} TRX) exceeds FEE_LIMIT_TRX (${formatTrx(feeLimit)}). Stake TRX for energy or raise FEE_LIMIT_TRX.` };
    }
    if (trx < needSun) {
      return { ok: false, needSun, detail, reason: `TRX balance ${formatTrx(trx)} is below the ${formatTrx(needSun)} TRX needed for energy/bandwidth` };
    }
    return { ok: true, needSun, detail, reason: '' };
  }
}

module.exports = { ResourceOracle };
