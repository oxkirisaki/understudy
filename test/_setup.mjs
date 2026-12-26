import { createApp } from '../server.mjs';
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export async function spawnApp(opts = {}) {
  const dir = opts.varDir || fs.mkdtempSync(path.join(os.tmpdir(), 'ust-'));
  const app = createApp({ varDir: dir });
  await new Promise((resolve, reject) => {
    app.listen(0, '127.0.0.1', (err) => (err ? reject(err) : resolve()));
  });
  const port = app.address().port;
  const base = 'http://127.0.0.1:' + port;
  return { app, base, dir,
    close: () => new Promise((resolve) => app.close(resolve)) };
}

export async function fetchJson(base, pathname, { method = 'GET', body, params } = {}) {
  const url = params ? base + pathname + '?' + new URLSearchParams(params).toString() : base + pathname;
  const init = { method };
  if (body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, init);
  let data;
  try { data = await res.json(); } catch { data = await res.text(); }
  return { status: res.status, body: data };
}

export function homeDir(dir) { return path.join(dir, 'sprites', 'home'); }
export function forksDir(dir) { return path.join(dir, 'sprites', 'forks'); }
