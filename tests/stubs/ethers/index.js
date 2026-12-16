'use strict';
// Test-only stand-in for ethers (deterministic fake crypto) so main.js can be smoke-tested without installing anything.
const crypto = require('crypto');
const sha = (b) => crypto.createHash('sha256').update(b).digest();
const clean = (h) => Buffer.from(String(h).replace(/^0x/, ''), 'hex');
class SigningKey {
  constructor(k) { this.k = k; }
  static computePublicKey(key) { const h = sha(clean(key)); return '0x04' + Buffer.concat([h, sha(h)]).toString('hex'); }
  sign(digest) {
    const d = clean(digest);
    return { r: '0x' + sha(Buffer.concat([d, Buffer.from('r')])).toString('hex'), s: '0x' + sha(Buffer.concat([d, Buffer.from('s')])).toString('hex'), yParity: 0, v: 27 };
  }
}
module.exports = {
  ethers: {
    SigningKey,
    keccak256: (hex) => '0x' + sha(clean(hex)).toString('hex'),
    Wallet: { createRandom: () => ({ privateKey: '0x' + crypto.randomBytes(32).toString('hex') }) }
  }
};
