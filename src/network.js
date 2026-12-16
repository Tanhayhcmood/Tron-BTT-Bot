'use strict';

/** All nodes must serve the same chain (blocks genesis mix-ups such as mainnet vs testnet). */
async function verifyNetwork({ pool, config, logger }) {
  const results = await pool.all('/wallet/getblockbynum', { num: 0 }, { timeoutMs: 5000 });
  const ids = new Map();
  for (const r of results) {
    if (r.ok && /^[0-9a-f]{64}$/i.test(r.data.blockID || '')) {
      const id = r.data.blockID.toLowerCase();
      ids.set(id, [...(ids.get(id) || []), r.node]);
    } else {
      logger.warn('node did not return the genesis block', { node: r.node, reason: r.ok ? 'bad response' : r.error.message });
    }
  }
  if (ids.size === 0) throw new Error('No node returned the genesis block');
  if (ids.size > 1) {
    throw new Error(`Nodes disagree about the network (genesis ids differ): ${JSON.stringify([...ids])}. Fix TRON_NODES.`);
  }
  const [genesis] = [...ids.keys()];
  if (config.expectedGenesis && genesis !== config.expectedGenesis) {
    throw new Error(`Network genesis ${genesis} does not match EXPECTED_GENESIS_BLOCK_ID`);
  }
  logger.info('network verified', { genesis, nodes: [...ids.values()][0].length });
  return genesis;
}

module.exports = { verifyNetwork };
