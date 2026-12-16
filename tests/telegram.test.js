'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { TelegramNotifier, NullNotifier } = require('../src/telegram');
const TelegramRateLimiter = require('../src/rateLimiter');
const { Metrics } = require('../src/metrics');

const CHAT = '123';
const PASS = 'correct-horse-battery';
const logger = { info() {}, warn() {}, error() {}, debug() {}, tail: () => ['10:00:01 INFO hello <b>'] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function setup() {
  const sent = [];
  const edits = [];
  const answers = [];
  const bot = {
    handlers: {}, on(e, f) { this.handlers[e] = f; },
    sendMessage: async (c, t, o) => { sent.push({ c: String(c), t, o }); },
    editMessageText: async (t, o) => { if (bot.failEdit) throw new Error(bot.failEdit); edits.push({ t, o }); },
    answerCallbackQuery: async (id, o) => { answers.push({ id, o }); },
    setMyCommands: async (list) => { bot.commands = list; },
    deleteMessage: async () => {}, stopPolling: async () => {}
  };
  const calls = { emergency: 0, failover: 0, paused: [] };
  const state = { paused: false, data: { pending: null, finalizing: [], history: [{ txId: 'a'.repeat(64), amount: '5000000', symbol: 'BTT', status: 'confirmed', finalized: true }], totals: { count: 1, failed: 0, amount: '5000000' } }, setPaused: async (v) => { calls.paused.push(v); state.paused = v; } };
  const ctx = () => ({
    sweeper: { sweepNow: async () => { calls.emergency++; return { status: 'sent' }; }, lastBalances: { token: 5n * 10n ** 18n, trx: 40_000_000n } },
    pool: { snapshot: () => [{ label: 'a.test', state: 'closed', penalized: false, latencyMs: 40, ok: 5, errors: 0, headNumber: 9, rps: 8, caps: { head: true, broadcast: true, solidity: true }, lastError: null }], forceFailover: () => { calls.failover++; return { from: 'a.test', to: 'b.test', switched: true }; } },
    watcher: { head: { number: 9, timestamp: 1000 }, ageMs: 1200 },
    state,
    adapter: { mode: 'trc20', symbol: 'BTT', decimals: 18, readBalances: async () => ({ token: 5n * 10n ** 18n, trx: 40_000_000n }) },
    oracle: { state: { energyFeeSun: 420, bandwidthFeeSun: 1000, energyAvailable: 100, bandwidthAvailable: 600, estimateEnergy: 65000, estimateError: '' } },
    genesis: 'aa'.repeat(32),
    runtime: { lagMs: 3 }
  });
  const config = { telegram: { token: '1:AAAAAAAAAAAAAAAAAAAAAAAA', chatId: CHAT, password: PASS }, dryRun: false, sourceAddress: 'TS', destinationAddress: 'TD', minSweepTokens: '1', quorumReads: 2, expirationSeconds: 60, nodes: [1, 2] };
  const n = new TelegramNotifier({ config, getContext: ctx, limiter: new TelegramRateLimiter(), logger, metrics: new Metrics(), botFactory: () => bot });
  return { n, bot, sent, calls, state, edits, answers };
}
const msg = (text, chat = CHAT) => ({ chat: { id: chat }, text, message_id: 1 });

test('NullNotifier is a harmless no-op', async () => {
  const n = new NullNotifier();
  n.send('x', {});
  await n.start();
  await n.stop();
});

test('strangers are ignored completely; wrong password is refused and locks out after 5 tries', async () => {
  const { n, sent } = setup();
  await n.start();
  await n._onMessage(msg('/status', '999'));
  assert.equal(sent.length, 0);
  for (let i = 0; i < 5; i++) await n._onMessage(msg('wrong'));
  await n._onMessage(msg(PASS)); // even the right password is refused while locked
  assert.match(sent.at(-1).t, /قفل/);
  assert.equal(n.authed.has(CHAT), false);
});

test('correct password authenticates, then every command answers without error', async () => {
  const { n, sent } = setup();
  await n.start();
  await n._onMessage(msg(PASS));
  assert.equal(n.authed.has(CHAT), true);
  const cmds = ['/start', '/help', '/status', '/balance', '/nodes', '/history', '/stats', '/settings', '/pending', '/rpc', '/health', '/network', '/resources', '/metrics', '/logs', '/failover', '/pause', '/resume', '/nonsense'];
  for (const c of cmds) {
    const before = sent.length;
    await n._onMessage(msg(c));
    assert.equal(sent.length, before + 1, `${c} must reply exactly once`);
    assert.ok(!/خطا در اجرای دستور/.test(sent.at(-1).t), `${c} failed: ${sent.at(-1).t}`);
  }
});

test('/logs escapes HTML so log lines can never break the message', async () => {
  const { n, sent } = setup();
  await n.start();
  await n._onMessage(msg(PASS));
  await n._onMessage(msg('/logs'));
  assert.ok(sent.at(-1).t.includes('&lt;b&gt;'));
});

test('/emergency needs the confirmation word within 60s; unconfirmed does nothing', async () => {
  const { n, sent, calls } = setup();
  await n.start();
  await n._onMessage(msg(PASS));
  await n._onMessage(msg('CONFIRM_EMERGENCY'));
  assert.equal(calls.emergency, 0);
  await n._onMessage(msg('/emergency'));
  await n._onMessage(msg('CONFIRM_EMERGENCY'));
  assert.equal(calls.emergency, 1);
  await n._onMessage(msg('CONFIRM_EMERGENCY')); // single use
  assert.equal(calls.emergency, 1);
});

test('a throwing command replies with an error instead of going silent', async () => {
  const { n, sent } = setup();
  const origCtx = n.ctx;
  n.ctx = () => ({ ...origCtx(), adapter: { mode: 'trc10', symbol: 'BTT', decimals: 6, readBalances: async () => { throw new Error('rpc down'); } } });
  await n.start();
  await n._onMessage(msg(PASS));
  await n._onMessage(msg('/balance'));
  assert.match(sent.at(-1).t, /rpc down/);
});

test('command rate limit: the 21st command within a minute is refused', async () => {
  const { n, sent } = setup();
  await n.start();
  await n._onMessage(msg(PASS));
  for (let i = 0; i < 20; i++) await n._onMessage(msg('/pause'));
  await n._onMessage(msg('/pause'));
  assert.match(sent.at(-1).t, /زیاد/);
});

test('every notification kind formats, escapes untrusted text, and stays within Telegram limits', () => {
  const { n } = setup();
  const d = { amountText: '1,000', symbol: 'BTT', txId: 'a'.repeat(64), latencyMs: 80, acceptedBy: 1, nodes: 2, blockNumber: 5, feeSun: '270000', reason: '<script>alert(1)</script>', failures: 2, trxSun: '1000000', sinceMs: 25000, number: 10, source: 'TSRC', destination: 'TDST', mode: 'trc20', dryRun: true,
    detail: { energyNeeded: 1, energyAvailable: 0, energySource: 'simulated', bandwidthNeeded: 270, bandwidthAvailable: 0, needTrx: '40', haveTrx: '1' } };
  for (const k of ['startup', 'sweep_sent', 'sweep_confirmed', 'sweep_finalized', 'sweep_failed', 'sweep_expired', 'broadcast_failed', 'insufficient_resources', 'low_trx', 'dry_run', 'stall', 'recovered', 'shutdown']) {
    const m = n._format(k, d);
    assert.ok(m && m.text.length > 5 && m.text.length < 4000, k);
    assert.ok(!m.text.includes('<script>'), `${k} must escape HTML`);
  }
  assert.equal(n._format('unknown_kind', d), null);
});

test('send() never throws even if formatting fails', () => {
  const { n } = setup();
  n.send('sweep_sent', null);
});

/* ---------------- glass button panel ---------------- */

const cb = (data, chat = CHAT) => ({ id: 'q1', data, message: { chat: { id: chat }, message_id: 7 } });
const allData = (rows) => rows.flat().map((b) => b.callback_data);

test('login shows the panel (menu text + glass keyboard) in ONE message; command list is registered', async () => {
  const { n, sent, bot } = setup();
  await n.start();
  await n._onMessage(msg(PASS));
  assert.equal(sent.length, 1);
  assert.ok(sent[0].o.reply_markup.inline_keyboard.length >= 8);
  assert.ok(bot.commands.some((c) => c.command === 'menu'));
});

test('EVERY button of the main menu works: opens its screen in place, with refresh + home buttons', async () => {
  const { n, edits, answers } = setup();
  await n.start();
  await n._onMessage(msg(PASS));
  const rows = n._menuRows(false);
  const targets = allData(rows).filter((d) => d.startsWith('v:') && d !== 'v:menu');
  assert.ok(targets.length >= 12, 'menu must expose all views');
  for (const d of targets) {
    const before = edits.length;
    await n._onCallback(cb(d));
    assert.equal(edits.length, before + 1, `${d} must edit the panel message`);
    const e = edits.at(-1);
    assert.ok(!/خطا:/.test(e.t), `${d}: ${e.t}`);
    const kb = allData(e.o.reply_markup.inline_keyboard);
    assert.ok(kb.includes('v:menu'), `${d} must have a way back`);
    assert.equal(e.o.message_id, 7);
  }
  assert.ok(answers.length >= targets.length, 'every tap is acknowledged (no endless spinner)');
});

test('every callback_data in every screen is valid, <= 64 bytes, and routable', async () => {
  const { n } = setup();
  await n.start();
  const names = ['menu', 'help', 'status', 'balance', 'nodes', 'rpc', 'history', 'pending', 'stats', 'metrics', 'health', 'network', 'resources', 'settings', 'logs'];
  for (const name of names) {
    const v = await n._view(name);
    assert.ok(v && v.text.length < 4096, name);
    for (const d of allData(v.rows)) {
      assert.ok(Buffer.byteLength(d) <= 64, `${d} too long`);
      const [kind, target] = d.split(':');
      if (kind === 'v') assert.ok(names.includes(target), `unknown view ${d}`);
      else if (kind === 'a') assert.ok(['pause', 'resume', 'failover', 'emg', 'emg_no', 'emg_ok'].includes(target), `unknown action ${d}`);
      else assert.fail(`bad data ${d}`);
    }
  }
});

test('pause / resume / failover buttons act and refresh the panel', async () => {
  const { n, edits, state, calls, answers } = setup();
  await n.start();
  await n._onMessage(msg(PASS));
  await n._onCallback(cb('a:pause'));
  assert.equal(state.paused, true);
  assert.ok(allData(edits.at(-1).o.reply_markup.inline_keyboard).includes('a:resume'), 'toggle flips to resume');
  assert.match(answers.at(-1).o.text, /متوقف/);
  await n._onCallback(cb('a:resume'));
  assert.equal(state.paused, false);
  await n._onCallback(cb('a:failover'));
  assert.equal(calls.failover, 1);
});

test('emergency button: needs a second confirmation tap; cancel and expiry do nothing; single use', async () => {
  const { n, calls, edits } = setup();
  await n.start();
  await n._onMessage(msg(PASS));
  await n._onCallback(cb('a:emg_ok')); // no prior request
  assert.equal(calls.emergency, 0);
  await n._onCallback(cb('a:emg'));
  assert.ok(allData(edits.at(-1).o.reply_markup.inline_keyboard).includes('a:emg_ok'));
  await n._onCallback(cb('a:emg_no'));
  await n._onCallback(cb('a:emg_ok'));
  assert.equal(calls.emergency, 0, 'cancelled');
  await n._onCallback(cb('a:emg'));
  await n._onCallback(cb('a:emg_ok'));
  assert.equal(calls.emergency, 1);
  await n._onCallback(cb('a:emg_ok'));
  assert.equal(calls.emergency, 1, 'single use');
  await n._onCallback(cb('a:emg'));
  n.emergency.set(CHAT, Date.now() - 1); // expired
  await n._onCallback(cb('a:emg_ok'));
  assert.equal(calls.emergency, 1);
});

test('buttons are protected: strangers ignored, unauthenticated get a locked alert, nothing is executed', async () => {
  const { n, edits, answers, calls } = setup();
  await n.start();
  await n._onCallback(cb('a:emg_ok', '999'));
  assert.equal(edits.length, 0);
  await n._onCallback(cb('a:pause'));
  assert.equal(edits.length, 0);
  assert.equal(calls.paused.length, 0);
  assert.match(answers.at(-1).o.text, /رمز/);
});

test('callback flood is rate limited; unknown data is rejected politely', async () => {
  const { n, answers } = setup();
  await n.start();
  await n._onMessage(msg(PASS));
  await n._onCallback(cb('zzz'));
  assert.match(answers.at(-1).o.text, /نامعتبر/);
  for (let i = 0; i < 45; i++) await n._onCallback(cb('v:status'));
  assert.match(answers.at(-1).o.text, /صبر/);
});

test('refresh with identical content ("message is not modified") is silent; failures to edit fall back to a new message', async () => {
  const { n, bot, sent } = setup();
  await n.start();
  await n._onMessage(msg(PASS));
  const before = sent.length;
  bot.failEdit = 'Bad Request: message is not modified';
  await n._onCallback(cb('v:status'));
  assert.equal(sent.length, before);
  bot.failEdit = 'Bad Request: message to edit not found';
  await n._onCallback(cb('v:status'));
  assert.equal(sent.length, before + 1);
});

test('a failing screen shows an error with a way back instead of a dead button', async () => {
  const { n, edits } = setup();
  const orig = n.ctx;
  n.ctx = () => ({ ...orig(), adapter: { mode: 'trc10', symbol: 'BTT', decimals: 6, readBalances: async () => { throw new Error('rpc down'); } } });
  await n.start();
  await n._onMessage(msg(PASS));
  await n._onCallback(cb('v:balance'));
  assert.match(edits.at(-1).t, /rpc down/);
  assert.ok(allData(edits.at(-1).o.reply_markup.inline_keyboard).includes('v:menu'));
});

test('notifications carry shortcut buttons to the matching screen; shutdown has none', () => {
  const { n } = setup();
  assert.ok(allData(n._notifRows('insufficient_resources')).includes('v:resources'));
  assert.ok(allData(n._notifRows('stall')).includes('a:failover'));
  assert.ok(allData(n._notifRows('sweep_sent')).includes('v:pending'));
  assert.equal(n._notifRows('shutdown'), null);
  for (const k of ['startup', 'sweep_confirmed', 'sweep_failed', 'low_trx', 'recovered', 'dry_run']) assert.ok(allData(n._notifRows(k)).includes('v:menu'), k);
});

test('notification delivery attaches the inline keyboard', async () => {
  const { n, sent } = setup();
  await n.start();
  n.send('sweep_confirmed', { amountText: '1', symbol: 'BTT', txId: 'a'.repeat(64), blockNumber: 5, feeSun: '0' });
  await sleep(50);
  assert.ok(sent.at(-1).o.reply_markup.inline_keyboard.length >= 2);
});
