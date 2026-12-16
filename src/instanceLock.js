'use strict';
/**
 * Single-instance lock that is SAFE in containers.
 *
 * The old PID-only lock breaks on Render/Docker: after a restart the new process often gets the same small PID as
 * the dead one, so a lock file that survived on a persistent disk looked "alive" forever and the bot refused to start.
 * This lock therefore lives in the OS temp dir (wiped on restart) and is additionally considered stale when
 * hostname / boot id differ, when the PID is our own, or when the PID is not running.
 */
const fs = require('fs').promises;
const os = require('os');
const path = require('path');
const fsSync = require('fs');

function bootId() {
  try {
    return fsSync.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch (_) {
    return '';
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM'; // exists but belongs to someone else
  }
}

class InstanceLock {
  constructor({ dir = os.tmpdir(), name = 'tron-btt-bot.lock', logger = null } = {}) {
    this.file = path.join(dir, name);
    this.dir = dir;
    this.logger = logger;
    this.held = false;
    this.me = { pid: process.pid, hostname: os.hostname(), bootId: bootId() };
  }

  _isStale(info) {
    if (!info || typeof info.pid !== 'number') return 'unreadable';
    if (info.hostname !== this.me.hostname) return 'different host/container';
    if (info.bootId !== this.me.bootId) return 'different boot';
    if (info.pid === this.me.pid) return 'same pid (previous run of this process id)';
    if (!pidAlive(info.pid)) return 'process not running';
    return null;
  }

  async acquire() {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const body = JSON.stringify({ ...this.me, startedAt: new Date().toISOString() });
        await fs.writeFile(this.file, body, { flag: 'wx', mode: 0o600 });
        this.held = true;
        return true;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        let info = null;
        try {
          info = JSON.parse(await fs.readFile(this.file, 'utf8'));
        } catch (_) {
          /* unreadable -> stale */
        }
        const why = this._isStale(info);
        if (!why) {
          throw new Error(`Another bot instance is already running (PID ${info.pid}, started ${info.startedAt}). Stop it first.`);
        }
        this.logger?.warn('removing stale instance lock', { reason: why });
        await fs.unlink(this.file).catch(() => {});
      }
    }
    throw new Error('Could not acquire the instance lock (race with another instance)');
  }

  async release() {
    if (!this.held) return;
    try {
      const info = JSON.parse(await fs.readFile(this.file, 'utf8'));
      if (info.pid === this.me.pid) await fs.unlink(this.file);
    } catch (_) {
      /* already gone */
    }
    this.held = false;
  }
}

module.exports = { InstanceLock };
