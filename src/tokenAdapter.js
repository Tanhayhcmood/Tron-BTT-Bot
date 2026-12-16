'use strict';
/**
 * Token adapters hide the TRC-10 / TRC-20 differences from the sweeper:
 *   init()                 verify the token's identity on-chain (symbol) and read its decimals
 *   readBalances(n)        { token: BigInt (lowest of n nodes), trx: BigInt (sun), degraded, nodes }
 *   intent(amount, to)     the transaction intent that tx.buildSweep() understands
 */
const address = require('./tron/address');

const hexToBigInt = (hex) => (hex && hex.length ? BigInt('0x' + hex) : 0n);

/** Accepts plain text ("BTT") or hex-encoded text ("425454"). */
function normalizeText(v) {
  if (typeof v !== 'string') return '';
  if (/^(?:[0-9a-fA-F]{2})+$/.test(v)) {
    const decoded = Buffer.from(v, 'hex').toString('utf8');
    if (/^[\x20-\x7e]+$/.test(decoded)) return decoded;
  }
  return v;
}

/** Prefer answers from nodes that have reached `minHead` (a lagging node would show a stale balance). */
function freshest(pool, ok, minHead) {
  if (!minHead) return ok;
  const fresh = ok.filter((r) => pool.headOf(r.url) >= minHead);
  return fresh.length > 0 ? fresh : ok;
}

function accountTrx(account) {
  return BigInt(account?.balance ?? 0);
}

class Trc10Adapter {
  constructor({ pool, owner, tokenId, expectedSymbol, logger }) {
    this.mode = 'trc10';
    this.pool = pool;
    this.owner = owner;
    this.tokenId = String(tokenId);
    this.expectedSymbol = expectedSymbol;
    this.logger = logger;
    this.symbol = '';
    this.decimals = 0;
  }

  async init() {
    const { data } = await this.pool.race('/wallet/getassetissuebyid', { value: this.tokenId }, {
      validate: (d) => d && d.id !== undefined
    });
    const abbr = normalizeText(data.abbr).toUpperCase();
    const name = normalizeText(data.name);
    this.symbol = abbr || name.toUpperCase();
    this.decimals = Number(data.precision ?? 0);
    if (!Number.isInteger(this.decimals) || this.decimals < 0 || this.decimals > 30) {
      throw new Error(`Unexpected TRC-10 precision: ${data.precision}`);
    }
    if (this.symbol !== this.expectedSymbol) {
      throw new Error(
        `TRC-10 token ${this.tokenId} has symbol "${this.symbol}" (name "${name}"), expected "${this.expectedSymbol}". Refusing to start.`
      );
    }
    this.logger?.info('TRC-10 token verified', { id: this.tokenId, symbol: this.symbol, name, decimals: this.decimals });
  }

  async readBalances(n = 1, { minHead = 0 } = {}) {
    const body = { address: this.owner, visible: true };
    const res = await this.pool.readQuorum('/wallet/getaccount', body, n, { minHead });
    if (res.ok.length === 0) throw res.errors[0] || new Error('balance read failed on all nodes');
    const ok = freshest(this.pool, res.ok, minHead);
    const tokens = ok.map((r) => {
      const entry = (r.data.assetV2 || []).find((a) => String(a.key) === this.tokenId);
      return BigInt(entry?.value ?? 0);
    });
    return {
      token: tokens.reduce((a, b) => (b < a ? b : a)),
      trx: accountTrx(ok[0].data),
      degraded: ok.length < Math.min(n, this.pool.nodes.length),
      nodes: ok.map((r) => r.node),
      urls: ok.map((r) => r.url),
      accountExists: Object.keys(ok[0].data).length > 0
    };
  }

  intent(amount, to) {
    return { mode: 'trc10', owner: this.owner, to, amount, assetId: this.tokenId };
  }
}

class Trc20Adapter {
  constructor({ pool, owner, contract, expectedSymbol, feeLimit, logger }) {
    this.mode = 'trc20';
    this.pool = pool;
    this.owner = owner;
    this.contract = contract;
    this.expectedSymbol = expectedSymbol;
    this.feeLimit = feeLimit;
    this.logger = logger;
    this.symbol = '';
    this.decimals = 0;
  }

  _body(selector, parameter = '') {
    return {
      owner_address: this.owner,
      contract_address: this.contract,
      function_selector: selector,
      parameter,
      visible: true
    };
  }

  static _validConstant(d) {
    return d && d.result && d.result.result === true && Array.isArray(d.constant_result) && d.constant_result.length > 0;
  }

  async _constant(selector, parameter = '') {
    const { data } = await this.pool.race('/wallet/triggerconstantcontract', this._body(selector, parameter), {
      validate: Trc20Adapter._validConstant
    });
    return data.constant_result[0];
  }

  async init() {
    const symHex = await this._constant('symbol()');
    this.symbol = Trc20Adapter._decodeAbiString(symHex).toUpperCase();
    this.decimals = Number(hexToBigInt(await this._constant('decimals()')));
    if (!Number.isInteger(this.decimals) || this.decimals < 0 || this.decimals > 30) {
      throw new Error(`Unexpected TRC-20 decimals: ${this.decimals}`);
    }
    if (this.symbol !== this.expectedSymbol) {
      throw new Error(
        `TRC-20 contract ${this.contract} has symbol "${this.symbol}", expected "${this.expectedSymbol}". Refusing to start.`
      );
    }
    this.logger?.info('TRC-20 token verified', { contract: this.contract, symbol: this.symbol, decimals: this.decimals });
  }

  static _decodeAbiString(hex) {
    if (!hex) return '';
    if (hex.length === 64) return Buffer.from(hex, 'hex').toString('utf8').replace(/\0+$/g, ''); // bytes32 symbols
    const len = Number(BigInt('0x' + hex.slice(64, 128)));
    return Buffer.from(hex.slice(128, 128 + len * 2), 'hex').toString('utf8');
  }

  async readBalances(n = 2, { minHead = 0 } = {}) {
    const param = Buffer.concat([Buffer.alloc(12), address.toBytes(this.owner).subarray(1)]).toString('hex');
    const [token, account] = await Promise.all([
      this.pool.readQuorum('/wallet/triggerconstantcontract', this._body('balanceOf(address)', param), n, {
        validate: Trc20Adapter._validConstant,
        minHead
      }),
      this.pool.race('/wallet/getaccount', { address: this.owner, visible: true }, { minHead })
    ]);
    if (token.ok.length === 0) throw token.errors[0] || new Error('balance read failed on all nodes');
    const used = freshest(this.pool, token.ok, minHead);
    const balances = used.map((r) => hexToBigInt(r.data.constant_result[0]));
    return {
      token: balances.reduce((a, b) => (b < a ? b : a)),
      trx: accountTrx(account.data),
      degraded: used.length < Math.min(n, this.pool.nodes.length),
      nodes: used.map((r) => r.node),
      urls: used.map((r) => r.url),
      accountExists: Object.keys(account.data).length > 0
    };
  }

  /**
   * Simulates transfer(to, amount) from the source wallet WITHOUT broadcasting.
   * Returns { ok, energy, reason }. energy includes the dynamic-energy penalty when the node reports one.
   */
  async simulateTransfer(to, amount) {
    const toBytes = address.toBytes(to);
    const param =
      Buffer.concat([Buffer.alloc(12), toBytes.subarray(1)]).toString('hex') + BigInt(amount).toString(16).padStart(64, '0');
    const { data } = await this.pool.race('/wallet/triggerconstantcontract', this._body('transfer(address,uint256)', param), {
      priority: 'low'
    });
    const contractRet = data.transaction?.ret?.[0]?.contractRet;
    const ok = data.result?.result === true && (!contractRet || contractRet === 'SUCCESS');
    const energy = Number(data.energy_used || 0) + Number(data.energy_penalty || 0);
    let reason = '';
    if (!ok) reason = normalizeText(data.result?.message || '') || contractRet || 'simulation failed';
    return { ok, energy, reason };
  }

  intent(amount, to) {
    return { mode: 'trc20', owner: this.owner, to, amount, contract: this.contract, feeLimit: this.feeLimit };
  }
}

function createAdapter(config, pool, logger) {
  return config.tokenMode === 'trc10'
    ? new Trc10Adapter({
        pool,
        owner: config.sourceAddress,
        tokenId: config.trc10TokenId,
        expectedSymbol: config.expectedSymbol,
        logger
      })
    : new Trc20Adapter({
        pool,
        owner: config.sourceAddress,
        contract: config.trc20Contract,
        expectedSymbol: config.expectedSymbol,
        feeLimit: config.feeLimitSun,
        logger
      });
}

module.exports = { Trc10Adapter, Trc20Adapter, createAdapter, normalizeText };
