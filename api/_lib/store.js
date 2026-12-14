/**
 * Storage abstraction: Upstash Redis REST API in production, TTL MemoryStore locally/tests.
 */

export class MemoryStore {
  constructor(nowFn = () => Date.now()) {
    this._now = nowFn;
    this._map = new Map();
  }

  _getEntry(key) {
    const entry = this._map.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && this._now() >= entry.expiresAt) {
      this._map.delete(key);
      return null;
    }
    return entry;
  }

  async get(key) {
    const entry = this._getEntry(key);
    return entry ? entry.value : null;
  }

  async set(key, value, options = {}) {
    const ex = Number(options.ex);
    const expiresAt = Number.isFinite(ex) && ex > 0 ? this._now() + ex * 1000 : null;
    this._map.set(key, { value: String(value), expiresAt });
    return 'OK';
  }

  async incr(key) {
    const entry = this._getEntry(key);
    const next = (entry ? Number(entry.value) || 0 : 0) + 1;
    this._map.set(key, { value: String(next), expiresAt: entry ? entry.expiresAt : null });
    return next;
  }

  async expire(key, seconds) {
    const entry = this._getEntry(key);
    if (!entry) return 0;
    entry.expiresAt = this._now() + Number(seconds) * 1000;
    return 1;
  }

  async del(key) {
    return this._map.delete(key) ? 1 : 0;
  }
}

export class UpstashStore {
  constructor(url, token, fetchImpl = fetch) {
    this.url = url.replace(/\/+$/, '');
    this.token = token;
    this.fetch = fetchImpl;
  }

  async _cmd(parts) {
    const response = await this.fetch(this.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(parts),
    });
    if (!response.ok) {
      throw new Error(`Upstash HTTP ${response.status}`);
    }
    const payload = await response.json();
    if (payload.error) {
      throw new Error(`Upstash error: ${payload.error}`);
    }
    return payload.result;
  }

  async get(key) {
    return this._cmd(['GET', key]);
  }

  async set(key, value, options = {}) {
    const args = ['SET', key, String(value)];
    const ex = Number(options.ex);
    if (Number.isFinite(ex) && ex > 0) {
      args.push('EX', String(Math.ceil(ex)));
    }
    return this._cmd(args);
  }

  async incr(key) {
    return Number(await this._cmd(['INCR', key]));
  }

  async expire(key, seconds) {
    return Number(await this._cmd(['EXPIRE', key, String(Math.ceil(seconds))]));
  }

  async del(key) {
    return Number(await this._cmd(['DEL', key]));
  }
}

let sharedMemoryStore = null;
let cachedUpstash = null;

export function getStore(env = process.env) {
  const url = env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL;
  const token = env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN;
  if (url && token) {
    if (!cachedUpstash || cachedUpstash.url !== url || cachedUpstash.token !== token) {
      cachedUpstash = { url, token, store: new UpstashStore(url, token) };
    }
    return cachedUpstash.store;
  }
  if (!sharedMemoryStore) {
    sharedMemoryStore = new MemoryStore();
  }
  return sharedMemoryStore;
}
