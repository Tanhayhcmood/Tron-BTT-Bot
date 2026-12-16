'use strict';
/**
 * Boots the REAL src/main.js as a child process (with test-only stand-ins for ethers/dotenv/telegram) against a mock
 * TRON node: config -> lock -> network check -> capability probe -> token check -> oracle -> watcher -> sweep ->
 * health endpoints -> graceful SIGTERM. Catches wiring mistakes that unit tests and `node --check` cannot see.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { startMockNode } = require('./helpers/mockNode');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DEST = 'TLa2f6VPqDgRE67v1736s7bJ8Ray5wYjU7';
const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
async function get(url, headers = {}) { const r = await fetch(url, { headers }); return { status: r.status, text: await r.text() }; }

test('SMOKE: main.js starts, sweeps a deposit, serves health endpoints, shuts down cleanly', async (t) => {
  const mock = await startMockNode();
  t.after(() => mock.close());
  const port = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-'));
  const token = 'health-token-0123456789';
  const env = {
    ...process.env,
    NODE_PATH: path.join(__dirname, 'stubs'),
    PRIVATE_KEY: '2'.repeat(64), DESTINATION_ADDRESS: DEST, TOKEN_MODE: 'trc10', TRON_NODES: mock.url,
    PORT: String(port), DRY_RUN: 'false', POLL_SLOW_MS: '200', POLL_FAST_MS: '40', POLL_LEAD_MS: '80', BLOCK_INTERVAL_MS: '250', REQUEST_TIMEOUT_MS: '1500',
    DATA_DIR: path.join(dir, 'data'), LOCK_DIR: path.join(dir, 'lock'), ALLOW_ROOT: 'true', HEALTH_TOKEN: token, LOG_LEVEL: 'info'
  };
  delete env.TELEGRAM_BOT_TOKEN;
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'main.js')], { env, cwd: path.join(__dirname, '..') });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  t.after(() => child.kill('SIGKILL'));
  const exited = new Promise((res) => child.on('exit', (code, sig) => res({ code, sig })));

  const until = async (cond, ms, what) => { const end = Date.now() + ms; while (Date.now() < end) { if (cond()) return; await sleep(50); } throw new Error(`timeout waiting for ${what}\n--- output ---\n${out}`); };
  await until(() => out.includes('bot is running'), 10000, 'bot to start');

  // health endpoints
  assert.deepEqual(await get(`http://127.0.0.1:${port}/healthz`), { status: 200, text: 'ok' });
  const brief = await get(`http://127.0.0.1:${port}/health`);
  assert.deepEqual(Object.keys(JSON.parse(brief.text)), ['status'], 'unauthenticated /health must be minimal');
  assert.equal((await get(`http://127.0.0.1:${port}/metrics`)).status, 404);
  const full = JSON.parse((await get(`http://127.0.0.1:${port}/health`, { Authorization: `Bearer ${token}` })).text);
  assert.ok(full.nodes && full.headBlock > 0);
  assert.equal((await get(`http://127.0.0.1:${port}/metrics`, { Authorization: `Bearer ${token}` })).status, 200);
  assert.ok(!out.includes('2'.repeat(64)), 'private key must never appear in output');

  // a deposit arrives -> swept exactly once
  mock.st.token = 7_000_000n;
  await until(() => mock.st.broadcasts.length >= 1, 8000, 'sweep broadcast');
  await sleep(1500);
  assert.deepEqual(mock.st.broadcasts, [7_000_000n]);

  // graceful shutdown: exit 0, lock released, state saved with the transfer
  child.kill('SIGTERM');
  const ex = await Promise.race([exited, sleep(10000).then(() => ({ code: 'hang' }))]);
  assert.equal(ex.code, 0, out);
  assert.equal(fs.existsSync(path.join(dir, 'lock', 'tron-btt-bot.lock')), false, 'lock must be released');
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'state.json'), 'utf8'));
  assert.ok(saved.history.length >= 1 || saved.pending, 'state must contain the transfer');
});

test('SMOKE: invalid configuration is reported completely and exits non-zero without starting', async () => {
  const env = { ...process.env, NODE_PATH: path.join(__dirname, 'stubs'), PRIVATE_KEY: 'nope', DESTINATION_ADDRESS: 'x', TOKEN_MODE: 'weird', ALLOW_ROOT: 'true' };
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'main.js')], { env, cwd: path.join(__dirname, '..') });
  let out = '';
  child.stderr.on('data', (d) => (out += d));
  child.stdout.on('data', (d) => (out += d));
  const code = await new Promise((r) => child.on('exit', r));
  assert.equal(code, 1);
  assert.match(out, /PRIVATE_KEY/);
  assert.match(out, /DESTINATION_ADDRESS/);
  assert.match(out, /TOKEN_MODE/);
});

test('SMOKE: with Telegram configured the real main.js registers the command menu and sends the startup + transfer notifications with buttons', async (t) => {
  const mock = await startMockNode();
  t.after(() => mock.close());
  const port = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-tg-'));
  const env = {
    ...process.env, NODE_PATH: path.join(__dirname, 'stubs'),
    PRIVATE_KEY: '3'.repeat(64), DESTINATION_ADDRESS: DEST, TOKEN_MODE: 'trc10', TRON_NODES: mock.url, PORT: String(port), DRY_RUN: 'false',
    POLL_FAST_MS: '40', POLL_LEAD_MS: '80', BLOCK_INTERVAL_MS: '250', REQUEST_TIMEOUT_MS: '1500',
    DATA_DIR: path.join(dir, 'data'), LOCK_DIR: path.join(dir, 'lock'), ALLOW_ROOT: 'true',
    TELEGRAM_BOT_TOKEN: '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ012345', TELEGRAM_CHAT_ID: '42', TELEGRAM_PASSWORD: 'a-long-password'
  };
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'main.js')], { env, cwd: path.join(__dirname, '..') });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  t.after(() => child.kill('SIGKILL'));
  const exited = new Promise((res) => child.on('exit', (code) => res(code)));
  const until = async (cond, ms, what) => { const end = Date.now() + ms; while (Date.now() < end) { if (cond()) return; await sleep(50); } throw new Error(`timeout waiting for ${what}\n${out}`); };

  await until(() => out.includes('bot is running'), 10000, 'start');
  await until(() => out.includes('FAKE_TG_SEND') && out.includes('FAKE_TG_COMMANDS'), 5000, 'startup message + command menu');
  assert.match(out, /FAKE_TG_SEND.*"buttons":1/);
  mock.st.token = 5_000_000n;
  await until(() => (out.match(/FAKE_TG_SEND/g) || []).length >= 3, 10000, 'transfer notifications');
  assert.ok(!out.includes('a-long-password'), 'password must never be logged');
  assert.ok(!out.includes('ABCDEFGHIJKLMNOPQRSTUVWXYZ012345'), 'bot token must never be logged');
  child.kill('SIGTERM');
  assert.equal(await Promise.race([exited, sleep(10000).then(() => 'hang')]), 0, out);
});
