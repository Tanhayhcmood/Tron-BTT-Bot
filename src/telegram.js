'use strict';
/**
 * Telegram control + notifications. Optional: without TELEGRAM_BOT_TOKEN a no-op notifier is used.
 *
 * Security: only TELEGRAM_CHAT_ID may talk to the bot; it must authenticate with TELEGRAM_PASSWORD
 * (constant-time compare, lock-out after 5 bad attempts). Notifications never block the transfer path.
 */
const crypto = require('crypto');
const { formatUnits, formatTrx } = require('./units');

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const short = (a) => (a && a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-6)}` : a || '');
const tronscan = (txId) => `https://tronscan.org/#/transaction/${txId}`;

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

class NullNotifier {
  send() {}
  async start() {}
  async stop() {}
}

class TelegramNotifier {
  constructor({ config, getContext, limiter, logger, metrics, botFactory = null }) {
    this.botFactory = botFactory;
    this.cfg = config.telegram;
    this.config = config;
    this.ctx = getContext; // () => { sweeper, pool, watcher, state, adapter, metrics }
    this.limiter = limiter;
    this.logger = logger;
    this.metrics = metrics;
    this.bot = null;
    this.authed = new Set();
    this.failedAuth = new Map(); // chatId -> { count, lockedUntil }
    this.emergency = new Map(); // chatId -> expiry
  }

  /* ---------------- lifecycle ---------------- */

  async start() {
    this.bot = this.botFactory
      ? this.botFactory(this.cfg.token)
      : new (require('node-telegram-bot-api'))(this.cfg.token, {
          polling: { autoStart: true, params: { timeout: 30 } },
          request: { timeout: 40000 } // never let a hung HTTPS call freeze the message queue
        });
    this.bot.on('polling_error', (e) => {
      const msg = String(e && e.message);
      this.metrics.inc('telegram_polling_errors');
      if (msg.includes('409')) this.logger.error('Telegram 409: another instance is polling with this bot token');
      else this.logger.warn('telegram polling error', { reason: msg.slice(0, 160) });
    });
    this.bot.on('message', (m) => this._onMessage(m).catch((e) => this.logger.error('telegram handler error', { reason: e.message })));
    this.bot.on('callback_query', (q) => this._onCallback(q).catch((e) => this.logger.error('telegram callback error', { reason: e.message })));
    if (typeof this.bot.setMyCommands === 'function') {
      // the "/" command menu inside Telegram
      Promise.resolve(
        this.bot.setMyCommands([
          { command: 'menu', description: 'پنل مدیریت' },
          { command: 'status', description: 'وضعیت' },
          { command: 'balance', description: 'موجودی' },
          { command: 'resources', description: 'TRX / Energy / Bandwidth' },
          { command: 'nodes', description: 'نودها' },
          { command: 'history', description: 'تاریخچه' },
          { command: 'health', description: 'سلامت' },
          { command: 'pause', description: 'توقف' },
          { command: 'resume', description: 'ادامه' },
          { command: 'emergency', description: 'انتقال فوری' }
        ])
      ).catch(() => {});
    }
  }

  async stop() {
    try {
      await this.bot?.stopPolling();
    } catch (_) {
      /* ignore */
    }
  }

  /* ---------------- outbound ---------------- */

  _deliver(html, priority = 0, rows = null) {
    if (!this.bot) return;
    if (this.limiter.messageQueue && this.limiter.messageQueue.length > 100 && priority < 2) {
      this.metrics.inc('telegram_dropped');
      return; // under a message storm keep only the important ones
    }
    const chatId = this.cfg.chatId;
    this.limiter
      .queueMessage(
        () => this.bot.sendMessage(chatId, html, { parse_mode: 'HTML', disable_web_page_preview: true, ...(rows ? { reply_markup: { inline_keyboard: rows } } : {}) }),
        chatId,
        priority
      )
      .then(() => this.metrics.inc('telegram_sent'))
      .catch((e) => {
        this.metrics.inc('telegram_failed');
        this.logger.warn('telegram send failed', { reason: String(e.message).slice(0, 160) });
      });
  }

  /** Fire-and-forget: NEVER awaited on the transfer path. */
  send(kind, d) {
    try {
      const msg = this._format(kind, d);
      if (msg) this._deliver(msg.text, msg.priority, this._notifRows(kind));
    } catch (e) {
      this.logger.warn('notification formatting failed', { kind, reason: e.message });
    }
  }

  /** Glass buttons under notifications: jump straight to the relevant panel view. */
  _notifRows(kind) {
    const b = (text, data) => ({ text, callback_data: data });
    const menu = [b('🏠 پنل مدیریت', 'v:menu')];
    switch (kind) {
      case 'shutdown':
        return null;
      case 'sweep_sent':
      case 'sweep_confirmed':
        return [[b('⏳ در جریان', 'v:pending'), b('📜 تاریخچه', 'v:history')], menu];
      case 'sweep_failed':
      case 'sweep_expired':
      case 'broadcast_failed':
        return [[b('📜 تاریخچه', 'v:history'), b('🌐 نودها', 'v:rpc')], [b('📋 لاگ‌ها', 'v:logs')], menu];
      case 'insufficient_resources':
      case 'low_trx':
        return [[b('⛽ منابع', 'v:resources'), b('💰 موجودی', 'v:balance')], menu];
      case 'stall':
        return [[b('🩺 سلامت', 'v:health'), b('🌐 نودها', 'v:rpc')], [b('🔀 تعویض نود', 'a:failover')], menu];
      default:
        return [menu];
    }
  }

  _format(kind, d) {
    const amount = d.amountText ? `<b>${esc(d.amountText)} ${esc(d.symbol || '')}</b>` : '';
    switch (kind) {
      case 'startup':
        return { priority: 1, text: `🟢 <b>ربات ترون BTT راه‌اندازی شد</b>\n💼 مبدأ: <code>${esc(short(d.source))}</code>\n📤 مقصد: <code>${esc(short(d.destination))}</code>\n🪙 توکن: ${esc(d.mode.toUpperCase())} ${esc(d.symbol)}\n🌐 نودها: ${d.nodes}${d.dryRun ? '\n⚠️ <b>DRY_RUN فعال است (ارسال واقعی انجام نمی‌شود)</b>' : ''}` };
      case 'sweep_sent':
        return { priority: 3, text: `⚡ <b>انتقال ارسال شد</b>\n💰 ${amount}\n⏱ تأخیر تشخیص→ارسال: ${d.latencyMs}ms\n📡 تأیید اولین نود (از ${d.nodes} نود پیکربندی‌شده)${d.degraded ? '\n⚠️ خواندن موجودی از تعداد نود کمتر از حد انتظار' : ''}\n🔗 <a href="${tronscan(d.txId)}">${esc(short(d.txId))}</a>` };
      case 'sweep_confirmed':
        return { priority: 3, text: `✅ <b>انتقال تأیید شد</b>\n💰 ${amount}\n🧱 بلاک: ${esc(d.blockNumber)}\n⛽ کارمزد: ${esc(formatTrx(d.feeSun || 0))} TRX\n🔗 <a href="${tronscan(d.txId)}">${esc(short(d.txId))}</a>` };
      case 'sweep_finalized':
        return { priority: 0, text: `🔒 انتقال نهایی (irreversible) شد\n🧱 بلاک ${esc(d.blockNumber)} · <a href="${tronscan(d.txId)}">${esc(short(d.txId))}</a>` };
      case 'sweep_failed':
        return { priority: 3, text: `❌ <b>انتقال روی زنجیره ناموفق بود</b>\n💰 ${amount}\n📝 ${esc(d.reason || '')}\n⛽ کارمزد سوخته: ${esc(formatTrx(d.feeSun || 0))} TRX\n🔗 <a href="${tronscan(d.txId)}">${esc(short(d.txId))}</a>\nربات در بلاک بعدی دوباره تلاش می‌کند.` };
      case 'sweep_expired':
        return { priority: 2, text: `⌛ تراکنش بدون ورود به بلاک منقضی شد؛ دوباره ارسال می‌شود.\n💰 ${amount}\n<code>${esc(short(d.txId))}</code>` };
      case 'broadcast_failed':
        return { priority: 3, text: `🚨 <b>ارسال روی همهٔ نودها رد شد</b>\n💰 ${amount}\n📝 ${esc(String(d.reason).slice(0, 600))}\n🔁 تعداد خطاهای پیاپی: ${d.failures}` };
      case 'insufficient_resources': {
        const dt = d.detail;
        const extra = dt
          ? `\n⚡ Energy: لازم ${esc(dt.energyNeeded)} / موجود ${esc(dt.energyAvailable)} (${esc(dt.energySource)})` +
            `\n📶 Bandwidth: لازم ${esc(dt.bandwidthNeeded)} / موجود ${esc(dt.bandwidthAvailable)}` +
            `\n💎 TRX لازم: ${esc(dt.needTrx)} · موجود: ${esc(dt.haveTrx)}`
          : '';
        return { priority: 3, text: `🚨 <b>انتقال انجام نشد: منابع کافی نیست (TRX/Energy/Bandwidth)</b>\n💰 ${amount}\n📝 ${esc(String(d.reason).slice(0, 350))}${extra}\nبه کیف پول مبدأ TRX واریز کنید؛ ربات در بلاک بعدی خودکار دوباره تلاش می‌کند.` };
      }
      case 'low_trx':
        return { priority: 2, text: `⚠️ موجودی TRX کیف پول مبدأ کم است: <b>${esc(formatTrx(d.trxSun))} TRX</b>\nبرای کارمزد (Bandwidth/Energy) شارژ کنید.` };
      case 'dry_run':
        return { priority: 1, text: `🧪 DRY_RUN: انتقال ساخته و اعتبارسنجی شد ولی ارسال نشد.\n💰 ${amount}\n<code>${esc(short(d.txId))}</code>` };
      case 'stall':
        return { priority: 3, text: `🚨 <b>بیش از ${Math.round(d.sinceMs / 1000)} ثانیه بلاک جدیدی دیده نشد</b>\nقطع‌کننده‌های مدار نودها ریست شد؛ در حال تلاش مجدد.` };
      case 'recovered':
        return { priority: 2, text: `🟢 دریافت بلاک‌ها دوباره برقرار شد (بلاک ${esc(d.number)}).` };
      case 'shutdown':
        return { priority: 3, text: `🔴 ربات متوقف شد: ${esc(d.reason)}` };
      default:
        return null;
    }
  }

  /* ---------------- inbound: command + glass-button panel ---------------- */

  _b(text, data) {
    return { text, callback_data: data };
  }

  _nav(view) {
    return [this._b('🔄 بازخوانی', `v:${view}`), this._b('🏠 منو', 'v:menu')];
  }

  _menuRows(paused) {
    const b = (t, d) => this._b(t, d);
    return [
      [b('📊 وضعیت', 'v:status'), b('💰 موجودی', 'v:balance')],
      [b('⛽ منابع', 'v:resources'), b('🌐 نودها', 'v:nodes')],
      [b('⏳ در جریان', 'v:pending'), b('📜 تاریخچه', 'v:history')],
      [b('📈 آمار و سرعت', 'v:stats'), b('🩺 سلامت', 'v:health')],
      [b('🌍 شبکه', 'v:network'), b('⚙️ تنظیمات', 'v:settings')],
      [b('📋 لاگ‌ها', 'v:logs'), b('🧮 متریک‌ها', 'v:metrics')],
      [paused ? b('▶️ ادامه انتقال خودکار', 'a:resume') : b('⏸ توقف انتقال خودکار', 'a:pause')],
      [b('🔀 تعویض نود اصلی', 'a:failover'), b('🔬 جزئیات RPC', 'v:rpc')],
      [b('🚨 انتقال فوری کل موجودی', 'a:emg')],
      [b('🔄 بازخوانی', 'v:menu')]
    ];
  }

  /** Every screen of the panel. Returns { text, rows }. */
  async _view(name) {
    const { sweeper, pool, watcher, state, adapter, oracle, genesis, runtime } = this.ctx();
    const cfg = this.config;
    const nav = () => [this._nav(name)];
    const head = watcher.head;

    switch (name) {
      case 'menu': {
        const p = state.data.pending;
        const bal = sweeper.lastBalances;
        const text =
          `🤖 <b>پنل مدیریت ربات BTT روی ترون</b>\n` +
          `${state.paused ? '⏸ <b>متوقف</b>' : '▶️ <b>فعال</b>'}${cfg.dryRun ? ' · 🧪 DRY_RUN' : ''}\n` +
          `🧱 بلاک ${head ? head.number : '—'} (${Math.round(watcher.ageMs / 1000)}s پیش)\n` +
          (bal ? `💰 آخرین موجودی: ${esc(formatUnits(bal.token, adapter.decimals))} ${esc(adapter.symbol)} · ${esc(formatTrx(bal.trx))} TRX\n` : '') +
          `⏳ در جریان: ${p ? `<code>${esc(short(p.txId))}</code>` : 'ندارد'}\n` +
          `✅ ${state.data.totals.count} موفق · ❌ ${state.data.totals.failed} ناموفق`;
        return { text, rows: this._menuRows(state.paused) };
      }

      case 'help':
        return {
          text:
            '❓ <b>راهنما</b>\nهمهٔ امکانات از دکمه‌های /menu در دسترس است. دستورهای متنی:\n' +
            '/menu /status /balance /resources /nodes /rpc /history /pending /stats /metrics\n' +
            '/health /network /settings /logs /pause /resume /failover /emergency',
          rows: [[this._b('🏠 پنل مدیریت', 'v:menu')]]
        };

      case 'status': {
        const p = state.data.pending;
        return {
          text:
            `📊 <b>وضعیت</b>\n${state.paused ? '⏸ متوقف' : '▶️ فعال'}${cfg.dryRun ? ' · DRY_RUN' : ''}\n` +
            `🧱 آخرین بلاک: ${head ? head.number : '—'} (${Math.round(watcher.ageMs / 1000)}s پیش)\n` +
            `⏳ در انتظار: ${p ? `<code>${esc(short(p.txId))}</code>` : 'ندارد'}\n` +
            `✅ انتقال موفق: ${state.data.totals.count} · ❌ ناموفق: ${state.data.totals.failed}`,
          rows: [nav()[0], [state.paused ? this._b('▶️ ادامه', 'a:resume') : this._b('⏸ توقف', 'a:pause')]]
        };
      }

      case 'balance': {
        const bal = await adapter.readBalances(cfg.quorumReads);
        return {
          text:
            `💰 <b>موجودی کیف پول مبدأ</b>\n<code>${esc(cfg.sourceAddress)}</code>\n\n` +
            `${esc(adapter.symbol)}: <b>${esc(formatUnits(bal.token, adapter.decimals))}</b>\nTRX: <b>${esc(formatTrx(bal.trx))}</b>`,
          rows: nav()
        };
      }

      case 'nodes': {
        const lines = pool.snapshot().map(
          (n) => `${n.state === 'open' ? '🔴' : n.penalized ? '🟠' : '🟢'} <code>${esc(n.label)}</code>\n   ⏱ ${n.latencyMs ?? '—'}ms · بلاک ${n.headNumber || '—'} · ok ${n.ok} · err ${n.errors}`
        );
        return { text: `🌐 <b>نودها</b>\n${lines.join('\n')}`, rows: [nav()[0], [this._b('🔀 تعویض نود اصلی', 'a:failover'), this._b('🔬 جزئیات', 'v:rpc')]] };
      }

      case 'rpc': {
        const lines = pool.snapshot().map(
          (n) =>
            `${n.state === 'open' ? '🔴' : n.penalized ? '🟠' : '🟢'} <code>${esc(n.label)}</code>\n` +
            `   ⏱ ${n.latencyMs ?? '—'}ms · بلاک ${n.headNumber || '—'} · rps ${n.rps} · ok ${n.ok} · err ${n.errors}\n` +
            `   head=${n.caps.head} bc=${n.caps.broadcast} sol=${n.caps.solidity}${n.lastError ? `\n   ⚠️ ${esc(String(n.lastError).slice(0, 80))}` : ''}`
        );
        return { text: `🔬 <b>جزئیات RPC</b>\n${lines.join('\n')}`, rows: [nav()[0], [this._b('🔀 تعویض نود اصلی', 'a:failover')]] };
      }

      case 'history': {
        const h = state.data.history.slice(-10).reverse();
        if (h.length === 0) return { text: '📭 هنوز انتقالی ثبت نشده است.', rows: nav() };
        const icon = { confirmed: '✅', failed: '❌', expired: '⌛' };
        return {
          text:
            '📜 <b>تاریخچه (۱۰ مورد آخر)</b>\n' +
            h
              .map(
                (e) =>
                  `${icon[e.status] || '•'} ${esc(formatUnits(BigInt(e.amount), adapter.decimals))} ${esc(e.symbol || '')} · <a href="${tronscan(e.txId)}">${esc(short(e.txId))}</a>${e.finalized === true ? ' 🔒' : ''}`
              )
              .join('\n'),
          rows: nav()
        };
      }

      case 'pending': {
        const p = state.data.pending;
        if (!p) return { text: '✅ تراکنشی در جریان نیست.', rows: nav() };
        const leftS = head ? Math.round((p.expiration - head.timestamp) / 1000) : '—';
        return {
          text:
            `⏳ <b>تراکنش در جریان</b>\n💰 ${esc(formatUnits(BigInt(p.amount), adapter.decimals))} ${esc(p.symbol)}\n` +
            `🔗 <a href="${tronscan(p.txId)}">${esc(short(p.txId))}</a>\n⌛ تا انقضا: ${leftS}s · ارسال مجدد: ${p.rebroadcasts || 0}`,
          rows: nav()
        };
      }

      case 'stats': {
        const s = this.metrics.snapshot();
        const t = (k) => (s.timings[k] ? `avg ${s.timings[k].avg}ms · p95 ${s.timings[k].p95}ms` : '—');
        return {
          text:
            `📈 <b>آمار و سرعت</b> (uptime ${Math.floor(s.uptimeSec / 60)} دقیقه)\n` +
            `تشخیص→ارسال: ${t('detect_to_broadcast_ms')}\nBroadcast: ${t('broadcast_ms')}\nRPC: ${t('rpc_latency_ms')}\n` +
            `بلاک‌های دیده‌شده: ${s.counters.blocks_seen || 0} · خطای RPC: ${s.counters.rpc_errors || 0} · hedge: ${s.counters.rpc_hedged_wins || 0}\n` +
            `مسیر سریع (probe): ${s.counters.probe_cycles || 0}`,
          rows: nav()
        };
      }

      case 'metrics': {
        const m = this.metrics.snapshot();
        const c = Object.entries(m.counters).map(([k, v]) => `${k}=${v}`).join(' · ') || '—';
        const t = Object.entries(m.timings).filter(([, v]) => v).map(([k, v]) => `${k}: avg ${v.avg} p95 ${v.p95} max ${v.max}`).join('\n') || '—';
        return { text: `🧮 <b>متریک‌ها</b>\n<code>${esc(c)}</code>\n\n<code>${esc(t)}</code>`, rows: nav() };
      }

      case 'health': {
        const nodes = pool.snapshot();
        const openN = nodes.filter((n) => n.state === 'open').length;
        const ageS = Math.round(watcher.ageMs / 1000);
        const ok = head && ageS < 15 && openN < nodes.length;
        return {
          text:
            `${ok ? '🟢' : '🔴'} <b>سلامت</b>\n🧱 بلاک ${head ? head.number : '—'} (${ageS}s پیش)\n` +
            `🌐 نودهای قطع‌شده: ${openN}/${nodes.length}\n🔁 Event-loop lag: ${runtime ? runtime.lagMs : '—'}ms\n` +
            `⏳ در جریان: ${state.data.pending ? 'بله' : 'خیر'} · نهایی‌سازی: ${(state.data.finalizing || []).length}\n` +
            `${state.paused ? '⏸ متوقف' : '▶️ فعال'}${cfg.dryRun ? ' · DRY_RUN' : ''}`,
          rows: nav()
        };
      }

      case 'network': {
        const s = oracle ? oracle.state : null;
        return {
          text:
            `🌍 <b>شبکه</b>\nGenesis: <code>${esc((genesis || '').slice(0, 16))}…</code>\n🧱 بلاک: ${head ? head.number : '—'}\n` +
            (s ? `⚡ قیمت Energy: ${s.energyFeeSun} sun · 📶 قیمت Bandwidth: ${s.bandwidthFeeSun} sun/byte` : ''),
          rows: nav()
        };
      }

      case 'resources': {
        if (!oracle) return { text: 'ℹ️ در دسترس نیست.', rows: nav() };
        const s = oracle.state;
        const bal = sweeper.lastBalances;
        return {
          text:
            `⛽ <b>منابع کیف پول مبدأ</b>\nTRX: <b>${bal ? esc(formatTrx(bal.trx)) : '—'}</b>\n` +
            `⚡ Energy موجود: ${s.energyAvailable}\n📶 Bandwidth موجود: ${s.bandwidthAvailable}\n` +
            `🧮 Energy یک انتقال: ${s.estimateEnergy ?? '—'}${s.estimateError ? ` (${esc(String(s.estimateError).slice(0, 60))})` : ''}`,
          rows: nav()
        };
      }

      case 'settings':
        return {
          text:
            `⚙️ <b>تنظیمات</b>\nتوکن: ${esc(adapter.mode.toUpperCase())} ${esc(adapter.symbol)} (${adapter.decimals} رقم اعشار)\n` +
            `پروفایل سرعت: ${esc(cfg.speedProfile || '—')} (tick ${cfg.pollFastMs ?? '—'}ms)\n` +
            `حداقل انتقال: ${esc(cfg.minSweepTokens)} ${esc(adapter.symbol)}\nQuorum خواندن: ${cfg.quorumReads}\n` +
            `اعتبار تراکنش: ${cfg.expirationSeconds}s\nنودها: ${cfg.nodes.length}\n` +
            `مقصد: <code>${esc(cfg.destinationAddress)}</code>`,
          rows: nav()
        };

      case 'logs': {
        const lines = this.logger.tail ? this.logger.tail(25) : [];
        let body = lines.map((l) => l.replace(/^\S+T(\S{8})\S*Z\s/, '$1 ')).join('\n');
        if (body.length > 3500) body = body.slice(-3500);
        return { text: `📋 <b>لاگ‌های اخیر</b>\n<pre>${esc(body || '—')}</pre>`, rows: nav() };
      }

      default:
        return null;
    }
  }

  /** Actions with side effects. Returns { text, rows, toast }. */
  async _action(name, chatId) {
    const { sweeper, pool, state, adapter } = this.ctx();
    switch (name) {
      case 'pause': {
        await state.setPaused(true);
        const v = await this._view('menu');
        return { ...v, toast: '⏸ انتقال خودکار متوقف شد', text: '⏸ <b>انتقال خودکار متوقف شد.</b>\n\n' + v.text };
      }
      case 'resume': {
        await state.setPaused(false);
        const v = await this._view('menu');
        return { ...v, toast: '▶️ انتقال خودکار فعال شد', text: '▶️ <b>انتقال خودکار فعال شد.</b>\n\n' + v.text };
      }
      case 'failover': {
        const r = pool.forceFailover();
        const v = await this._view('rpc');
        const line = r.switched ? `🔀 نود اصلی از <code>${esc(r.from)}</code> به <code>${esc(r.to)}</code> تغییر کرد (۶۰ ثانیه).` : 'ℹ️ نود دیگری برای تعویض وجود ندارد.';
        return { ...v, toast: r.switched ? '🔀 نود اصلی تعویض شد' : 'نود دیگری نیست', text: `${line}\n\n${v.text}` };
      }
      case 'emg': {
        this.emergency.set(chatId, Date.now() + 60000);
        const bal = sweeper.lastBalances;
        return {
          text:
            `🚨 <b>انتقال فوری کل موجودی</b>\n` +
            (bal ? `💰 آخرین موجودی: ${esc(formatUnits(bal.token, adapter.decimals))} ${esc(adapter.symbol)}\n` : '') +
            `📤 مقصد: <code>${esc(this.config.destinationAddress)}</code>\n\nبرای تأیید ظرف ۶۰ ثانیه دکمهٔ زیر را بزنید (یا عبارت <code>CONFIRM_EMERGENCY</code> را بفرستید).`,
          rows: [[this._b('✅ بله، همین حالا منتقل کن', 'a:emg_ok')], [this._b('❌ انصراف', 'a:emg_no')]],
          toast: 'منتظر تأیید'
        };
      }
      case 'emg_no': {
        this.emergency.delete(chatId);
        const v = await this._view('menu');
        return { ...v, toast: 'لغو شد' };
      }
      case 'emg_ok': {
        const exp = this.emergency.get(chatId);
        this.emergency.delete(chatId);
        if (!exp || Date.now() > exp) {
          const v = await this._view('menu');
          return { ...v, toast: '⌛ درخواست منقضی شده', text: '⌛ درخواست منقضی شده است. دوباره از منو اقدام کنید.\n\n' + v.text };
        }
        try {
          const r = await sweeper.sweepNow();
          return {
            text: `🚨 نتیجهٔ انتقال فوری: <b>${esc(r.status)}</b>${r.balance !== undefined ? ` (موجودی ${esc(formatUnits(r.balance, adapter.decimals))})` : ''}`,
            rows: [[this._b('⏳ در جریان', 'v:pending'), this._b('🏠 منو', 'v:menu')]],
            toast: `نتیجه: ${r.status}`
          };
        } catch (e) {
          return { text: `❌ ${esc(e.message)}`, rows: [[this._b('🏠 منو', 'v:menu')]], toast: 'خطا' };
        }
      }
      default:
        return null;
    }
  }

  async _onMessage(msg) {
    const chatId = String(msg.chat.id);
    if (chatId !== String(this.cfg.chatId)) return; // ignore strangers silently
    const text = (msg.text || '').trim();
    if (!text) return;
    const reply = (html, rows = null) =>
      this.bot.sendMessage(chatId, html, { parse_mode: 'HTML', disable_web_page_preview: true, ...(rows ? { reply_markup: { inline_keyboard: rows } } : {}) });

    if (!this.authed.has(chatId)) {
      const f = this.failedAuth.get(chatId) || { count: 0, lockedUntil: 0 };
      if (Date.now() < f.lockedUntil) return reply('🔒 به‌دلیل تلاش‌های ناموفق، موقتاً قفل شده است.');
      if (safeEqual(text, this.cfg.password)) {
        this.authed.add(chatId);
        this.failedAuth.delete(chatId);
        this.bot.deleteMessage(chatId, msg.message_id).catch(() => {});
        const v = await this._view('menu');
        return reply('🔓 <b>احراز هویت موفق بود.</b>\n\n' + v.text, v.rows);
      }
      f.count++;
      if (f.count >= 5) {
        f.lockedUntil = Date.now() + 15 * 60 * 1000;
        f.count = 0;
      }
      this.failedAuth.set(chatId, f);
      this.metrics.inc('telegram_auth_failed');
      return reply('🔒 ربات خصوصی است. رمز عبور را ارسال کنید.');
    }

    // sliding-window limit (20/min) so a compromised/buggy client cannot hammer the bot
    const now = Date.now();
    const win = (this.cmdTimes = (this.cmdTimes || []).filter((t) => now - t < 60000));
    if (win.length >= 20) return reply('⏳ تعداد دستورها زیاد است؛ کمی صبر کنید.');
    win.push(now);

    const cmd = text.split(/\s+/)[0].toLowerCase().replace(/@.*$/, '');
    const VIEW = {
      '/start': 'menu', '/menu': 'menu', '/panel': 'menu', '/help': 'help', '/status': 'status', '/balance': 'balance',
      '/nodes': 'nodes', '/rpc': 'rpc', '/history': 'history', '/pending': 'pending', '/stats': 'stats', '/metrics': 'metrics',
      '/health': 'health', '/network': 'network', '/resources': 'resources', '/settings': 'settings', '/logs': 'logs'
    };
    const ACTION = { '/pause': 'pause', '/resume': 'resume', '/failover': 'failover', '/emergency': 'emg', confirm_emergency: 'emg_ok' };

    try {
      let out = null;
      if (VIEW[cmd]) out = await this._view(VIEW[cmd]);
      else if (ACTION[cmd]) out = await this._action(ACTION[cmd], chatId);
      else if (text.startsWith('/')) return reply('دستور ناشناخته. برای پنل: /menu');
      else return; // plain text after login: ignore
      if (out) return reply(out.text, out.rows);
    } catch (e) {
      this.logger.warn('telegram command failed', { cmd, reason: e.message });
      return reply(`❌ خطا در اجرای دستور: ${esc(String(e.message).slice(0, 200))}`, [[this._b('🏠 منو', 'v:menu')]]).catch(() => {});
    }
  }

  /** Taps on the glass buttons: edit the panel message in place. */
  async _onCallback(q) {
    const chatId = String(q.message?.chat?.id ?? '');
    const answer = (opts) => this.bot.answerCallbackQuery?.(q.id, opts)?.catch?.(() => {});
    if (chatId !== String(this.cfg.chatId)) return answer();
    if (!this.authed.has(chatId)) return answer({ text: '🔒 ابتدا رمز عبور را در چت بفرستید', show_alert: true });

    const now = Date.now();
    const win = (this.cbTimes = (this.cbTimes || []).filter((t) => now - t < 60000));
    if (win.length >= 40) return answer({ text: '⏳ کمی صبر کنید', show_alert: false });
    win.push(now);

    const data = String(q.data || '');
    const [kind, name] = data.split(':');
    let out = null;
    try {
      if (kind === 'v') out = await this._view(name);
      else if (kind === 'a') out = await this._action(name, chatId);
    } catch (e) {
      this.logger.warn('telegram button failed', { data, reason: e.message });
      out = { text: `❌ خطا: ${esc(String(e.message).slice(0, 200))}`, rows: [[this._b('🏠 منو', 'v:menu')]], toast: 'خطا' };
    }
    if (!out) return answer({ text: 'نامعتبر' });
    await answer(out.toast ? { text: out.toast } : undefined);

    const opts = { chat_id: q.message.chat.id, message_id: q.message.message_id, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: { inline_keyboard: out.rows || [] } };
    try {
      await this.bot.editMessageText(out.text, opts);
    } catch (e) {
      if (/not modified/i.test(String(e.message))) return; // same content (refresh with no change)
      await this.bot.sendMessage(chatId, out.text, { parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: opts.reply_markup }).catch(() => {});
    }
  }
}

module.exports = { TelegramNotifier, NullNotifier };
