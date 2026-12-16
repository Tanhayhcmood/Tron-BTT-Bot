'use strict';
/** Minimal mock TRON full node (HTTP) used by the end-to-end and smoke tests. */
const http = require('http');
const pb = require('../../src/tron/protobuf');
const tx = require('../../src/tron/tx');

function startMockNode({ delayMs = 0, blockMs = 250, shared = null } = {}) {
  // `shared`: reuse another mock's chain state (several nodes serving ONE chain, like real providers)
  const st = shared || { t0: Date.now(), blockMs, head: 1000, token: 0n, trx: 100_000_000n, broadcasts: [], txs: new Map(), hits: {} };
  const timer = shared ? null : setInterval(() => { st.head++; st.headAt = Date.now(); }, blockMs);
  // chain timestamps follow REAL time (slot grid), like the real chain, so phase-locked polling can be tested
  const block = (n) => ({
    blockID: n.toString(16).padStart(64, '0'),
    block_header: { raw_data: { number: n, timestamp: st.t0 + (n - 1000) * st.blockMs, parentHash: (n - 1).toString(16).padStart(64, '0') } }
  });
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => setTimeout(() => {
      const p = req.url;
      st.hits[p] = (st.hits[p] || 0) + 1;
      const b = body ? JSON.parse(body) : {};
      const send = (o, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (p === '/wallet/getblock' || p === '/wallet/getnowblock' || p === '/walletsolidity/getnowblock') return send(block(st.head));
      if (p === '/wallet/getblockbynum') return send({ blockID: '00000000000000000000000000000000000000000000000000000000000000aa' });
      if (p === '/wallet/getassetissuebyid') return send({ id: '1002000', name: Buffer.from('BitTorrent').toString('hex'), abbr: Buffer.from('BTT').toString('hex'), precision: 6 });
      if (p === '/wallet/getaccount') return send({ balance: Number(st.trx), assetV2: st.token > 0n ? [{ key: '1002000', value: Number(st.token) }] : [] });
      if (p === '/wallet/getchainparameters') return send({ chainParameter: [{ key: 'getEnergyFee', value: 420 }, { key: 'getTransactionFee', value: 1000 }] });
      if (p === '/wallet/getaccountresource') return send({ freeNetLimit: 600, freeNetUsed: 0 });
      if (p === '/wallet/broadcasthex') {
        if (b.transaction === '0a00') return send({ result: false, code: 'OTHER_ERROR', message: '' });
        const top = pb.decode(Buffer.from(b.transaction, 'hex'));
        const raw = pb.first(top, 1).value;
        const d = tx.decodeRawData(raw);
        const inner = pb.decode(d.contracts[0].value);
        const amount = BigInt(pb.first(inner, 4).value);
        const txId = tx.txIdOf(raw);
        if (st.txs.has(txId)) return send({ result: false, code: 'DUP_TRANSACTION_ERROR', message: '' });
        if (amount > st.token) return send({ result: false, code: 'CONTRACT_VALIDATE_ERROR', message: Buffer.from('assetBalance is not sufficient.').toString('hex') });
        st.broadcasts.push(amount);
        (st.broadcastAt = st.broadcastAt || []).push(Date.now());
        st.token -= amount;
        st.txs.set(txId, { block: st.head + 1 });
        return send({ result: true, txid: txId });
      }
      if (p === '/wallet/gettransactioninfobyid' || p === '/walletsolidity/gettransactioninfobyid') {
        const t = st.txs.get(b.value);
        const need = p.startsWith('/walletsolidity') ? 5 : 0;
        if (t && st.head >= t.block + need) return send({ id: b.value, blockNumber: t.block, fee: 270000, receipt: { net_usage: 270 } });
        return send({});
      }
      send({ Error: 'unknown ' + p }, 404);
    }, delayMs));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ st, url: `http://127.0.0.1:${server.address().port}`, close: () => { if (timer) clearInterval(timer); server.close(); } })));
}

module.exports = { startMockNode };
