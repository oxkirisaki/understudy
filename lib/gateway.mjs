import fs from 'node:fs';
// Connector gateway — mimics the Sprites gateway contract.
// The mock credential lives in memory only; it is never written to disk and
// never logged or returned by this module.
export const MOCK_CREDENTIAL = 'ghp_mock_0123456789abcdef0123456789abcdef01234567';

const KEY_LIKE_NAMES = ['NVIDIA_API_KEY', 'API_KEY', 'SECRET_KEY', 'SPRITES_GATEWAY_BASE', 'GITHUB_TOKEN'];

export class Gateway {
  constructor({ mode, logFile } = {}) {
    this.mode = mode || process.env.UNDERSTUDY_GATEWAY || 'mock';
    this.logFile = logFile || null;
    this.callLog = [];
    if (this.logFile) {
      try {
        this.callLog = fs.readFileSync(this.logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
      } catch { this.callLog = []; }
    }
    this.base = process.env.SPRITES_GATEWAY_BASE || '';
  }

  _record(provider, connectionId, requestPath, method, status) {
    this.callLog.push({
      ts: new Date().toISOString(),
      provider,
      connectionId,
      path: requestPath,
      method,
      status,
    });
    if (this.logFile) {
      try { fs.appendFileSync(this.logFile, JSON.stringify(this.callLog[this.callLog.length - 1]) + '\n'); } catch { /* ignore */ }
    }
  }

  async call(provider, connectionId, requestPath, method = 'GET', body) {
    // Read-only enforcement: github connector refuses any non-GET call,
    // especially during rehearsal when only read-only connector calls are allowed.
    if (provider === 'github' && method !== 'GET') {
      this._record(provider, connectionId, requestPath, method, 403);
      return {
        ok: false,
        status: 403,
        body: { error: 'github connector is read-only during rehearsal; non-GET calls are refused' },
      };
    }

    if (this.mode === 'sprites') {
      const base = this.base.replace(/\/$/, '');
      const url = base + '/' + provider + '/' + connectionId + '/' + (requestPath.startsWith('/') ? requestPath.slice(1) : requestPath);
      const payload = body === undefined || method === 'GET' ? undefined : (typeof body === 'string' ? body : JSON.stringify(body));
      return this._fetchUrl(provider, connectionId, requestPath, method, url, payload);
    }

    // ---- mock mode (default locally) ----
    if (provider === 'github') {
      if (method !== 'GET') {
        this._record(provider, connectionId, requestPath, method, 403);
        return { ok: false, status: 403, body: { error: 'github connector is read-only; only GET is allowed' } };
      }
      const url = 'https://api.github.com' + (requestPath.startsWith('/') ? requestPath : '/' + requestPath);
      return this._fetchUrl(provider, connectionId, requestPath, method, url, undefined);
    }

    if (provider === 'model') {
      const live = !!(process.env.NVIDIA_API_KEY && process.env.UNDERSTUDY_LIVE_MODEL === '1');
      if (live) {
        const model = process.env.UNDERSTUDY_MODEL || 'nvidia/nemotron-3.5-lightning-30b-a3b';
        const url = 'https://integrate.api.nvidia.com/v1/chat/completions';
        const payload = JSON.stringify({
          model,
          messages: Array.isArray(body) ? body : [{ role: 'user', content: typeof body === 'string' ? body : JSON.stringify(body) }],
        });
        return this._fetchUrl(provider, connectionId, requestPath, 'POST', url, payload, { authorization: `Bearer ${process.env.NVIDIA_API_KEY}` });
      }
      const input = typeof body === 'string' ? body : JSON.stringify(body ?? {});
      const reply = `Understudy model (canned mock response): received ${input.slice(0, 120)}. ` +
        'No live model is configured for this gateway.';
      this._record(provider, connectionId, requestPath, 'POST', 200);
      return { ok: true, status: 200, body: { reply, canned: true, provider: 'model' } };
    }

    this._record(provider, connectionId, requestPath, method, 404);
    return { ok: false, status: 404, body: { error: 'unknown provider' } };
  }

  async _fetchUrl(provider, connectionId, requestPath, method, url, payload, extraHeaders) {
    try {
      const headers = { accept: 'application/json' };
      if (payload) headers['content-type'] = 'application/json';
      if (extraHeaders) Object.assign(headers, extraHeaders);
      const res = await fetch(url, { method, headers, body: payload });
      let data;
      try { data = await res.text(); } catch { data = ''; }
      this._record(provider, connectionId, requestPath, method, res.status);
      return { ok: res.status >= 200 && res.status < 300, status: res.status, body: data };
    } catch (err) {
      this._record(provider, connectionId, requestPath, method, 0);
      return { ok: false, status: 0, body: { error: String(err.message || err) } };
    }
  }

  list() {
    return {
      mode: this.mode,
      mock: this.mode === 'mock',
      sprites: this.mode === 'sprites',
      base: this.base,
      providers: [
        { provider: 'github', readOnly: true },
        { provider: 'model', live: !!(process.env.NVIDIA_API_KEY && process.env.UNDERSTUDY_LIVE_MODEL === '1') },
      ],
    };
  }

  getCallLog() { return this.callLog.slice(); }
  getCredentialHint() { return null; } // never on disk, never exposed
}
