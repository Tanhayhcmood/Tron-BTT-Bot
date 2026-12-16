'use strict';
/** Tiny leveled logger that scrubs secrets (private key, API keys, passwords, bot token) from every line. */
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

function createLogger({ level = 'info', secrets = [], sink = console, ringSize = 300 } = {}) {
  const ring = [];
  const threshold = LEVELS[level] ?? LEVELS.info;
  const secretList = secrets.filter((s) => typeof s === 'string' && s.length >= 6);

  function redact(text) {
    let out = String(text);
    for (const s of secretList) out = out.split(s).join('[REDACTED]');
    out = out.replace(/\b(?:0x)?[0-9a-fA-F]{64}\b/g, (m) => (m.length === 64 || m.length === 66 ? '[HEX64]' : m));
    out = out.replace(/\b\d{6,}:[A-Za-z0-9_-]{30,}\b/g, '[TELEGRAM_TOKEN]');
    return out;
  }

  function write(lvl, msg, meta) {
    if (LEVELS[lvl] < threshold) return;
    let line = `${new Date().toISOString()} ${lvl.toUpperCase().padEnd(5)} ${msg}`;
    if (meta !== undefined) {
      try {
        line += ' ' + JSON.stringify(meta, (_, v) => (typeof v === 'bigint' ? v.toString() : v));
      } catch (_) {
        line += ' [unserializable meta]';
      }
    }
    const clean = redact(line);
    ring.push(clean);
    if (ring.length > ringSize) ring.shift();
    const fn = lvl === 'error' ? sink.error : lvl === 'warn' ? sink.warn : sink.log;
    fn.call(sink, clean);
  }

  return {
    redact,
    tail: (n = 30) => ring.slice(-n),
    debug: (m, x) => write('debug', m, x),
    info: (m, x) => write('info', m, x),
    warn: (m, x) => write('warn', m, x),
    error: (m, x) => write('error', m, x)
  };
}

module.exports = { createLogger };
