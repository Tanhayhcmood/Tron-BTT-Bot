'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { NodePool, NodeError } = require('../src/nodePool');

const resp = (body, { status = 200, headers = {} } = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (k) => headers[k.toLowerCase()] ?? null },
  json: async () => body
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makePool(handlers, opts = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const host = new URL(url).host;
    calls.push(host);
    return handlers[host](init, url);
  };
  const nodes = Object.keys(handlers).map((h) => ({ url: `https://${h}` }));
  return { pool: new NodePool({ nodes, fetchImpl, timeoutMs: 200, hedgeDelayMs: 30, ...opts }), calls };
}

test('race: fails over to the next node when the first errors', async () => {
  const { pool } = makePool({ 'a.test': async () => { throw new Error('boom'); }, 'b.test': async () => resp({ ok: 1 }) });
  const r = await pool.race('/x', {});
  assert.deepEqual(r.data, { ok: 1 });
  assert.equal(r.node, 'b.test');
});

test('race: hedges when the first node is slow, slow answer is ignored', async () => {
  const { pool } = makePool({
    'slow.test': async () => { await sleep(120); return resp({ from: 'slow' }); },
    'fast.test': async () => resp({ from: 'fast' })
  });
  pool.nodes[0].latency = 10; // slow one is ranked first
  pool.nodes[1].latency = 50;
  const t0 = Date.now();
  const r = await pool.race('/x', {});
  assert.equal(r.data.from, 'fast');
  assert.ok(Date.now() - t0 < 110, 'must not wait for the slow node');
});

test('race: invalid answers (validation) are treated as failures', async () => {
  const { pool } = makePool({ 'a.test': async () => resp({ bad: true }), 'b.test': async () => resp({ good: true }) });
  const r = await pool.race('/x', {}, { validate: (d) => d.good === true });
  assert.equal(r.node, 'b.test');
});

test('race: rejects with a summary when every node fails (and never leaks full URLs)', async () => {
  const { pool } = makePool({ 'a.test': async () => resp({}, { status: 500 }), 'b.test': async () => { throw new Error('down'); } });
  await assert.rejects(pool.race('/secret-path', {}), (e) => e instanceof NodeError && /all nodes failed/.test(e.message) && !e.message.includes('https://'));
});

test('circuit breaker opens after repeated failures and ranks the node out', async () => {
  let t = 1000;
  const { pool, calls } = makePool(
    { 'bad.test': async () => { throw new Error('x'); }, 'good.test': async () => { await sleep(8); return resp({ ok: true }); } },
    { now: () => t, breaker: { threshold: 2, baseMs: 5000, maxMs: 60000 } }
  );
  pool.nodes[0].latency = 1; // bad ranks first (the fake clock reports 0ms latency for good, so pin it high)
  pool.nodes[1].latency = 1000;
  for (let i = 0; i < 3; i++) await pool.race('/x', {});
  assert.equal(pool.snapshot()[0].state, 'open');
  calls.length = 0;
  await pool.race('/x', {});
  assert.deepEqual(calls, ['good.test']); // bad node skipped while open
  t += 6000; // half-open after back-off
  assert.equal(pool.snapshot()[0].state, 'closed');
});

test('429 opens the node for Retry-After without counting as failure', async () => {
  let t = 0;
  const { pool } = makePool(
    { 'rl.test': async () => resp({}, { status: 429, headers: { 'retry-after': '3' } }), 'ok.test': async () => resp({ ok: 1 }) },
    { now: () => t }
  );
  pool.nodes[0].latency = 1;
  await pool.race('/x', {});
  assert.equal(pool.nodes[0].openUntil, 3000);
  assert.equal(pool.nodes[0].err, 0);
});

test('api "Error" field is a request error, not a node failure', async () => {
  const { pool } = makePool({ 'a.test': async () => resp({ Error: 'bad request' }) });
  await assert.rejects(pool.race('/x', {}));
  assert.equal(pool.nodes[0].failures, 0);
});

test('timeouts abort the request', async () => {
  const { pool } = makePool({ 'a.test': (init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(new Error('aborted')))) });
  await assert.rejects(pool.race('/x', {}, { timeoutMs: 50 }), /all nodes failed/);
  assert.equal(pool.nodes[0].err, 1);
});

test('readMany returns every successful answer and the errors', async () => {
  const { pool } = makePool({ 'a.test': async () => resp({ v: 1 }), 'b.test': async () => { throw new Error('x'); }, 'c.test': async () => resp({ v: 3 }) });
  const { ok, errors } = await pool.readMany('/x', {}, 3);
  assert.equal(ok.length, 2);
  assert.equal(errors.length, 1);
});

test('all(): broadcast reaches every node even if some are open/failing', async () => {
  const { pool, calls } = makePool({ 'a.test': async () => resp({ result: true }), 'b.test': async () => { throw new Error('x'); } });
  pool.nodes[1].openUntil = Date.now() + 60000;
  const res = await pool.all('/wallet/broadcasthex', {});
  assert.equal(res.length, 2);
  assert.equal(calls.length, 2);
  assert.equal(res.filter((r) => r.ok).length, 1);
});

test('API key header is sent only when configured', async () => {
  let seen;
  const pool = new NodePool({
    nodes: [{ url: 'https://k.test', apiKey: 'KEY123456' }],
    fetchImpl: async (u, init) => { seen = init.headers; return resp({ ok: 1 }); }
  });
  await pool.race('/x', {});
  assert.equal(seen['TRON-PRO-API-KEY'], 'KEY123456');
});
