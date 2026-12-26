import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Runtime, safeJoin, snapshotDir } from './lib/runtime.mjs';
import { Gateway, MOCK_CREDENTIAL } from './lib/gateway.mjs';
import { runTask } from './lib/agent.mjs';
import { publicSandboxInfo } from './lib/sandbox.mjs';
import { seedWorkspace, isEmpty } from './lib/seed.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(HERE, 'public');
const KEY_LIKE_NAMES = ['NVIDIA_API_KEY', 'GITHUB_TOKEN', 'SPRITES_TOKEN'];

const now = () => new Date().toISOString();
const rid = (p) => p + '-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');

function listFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const walk = (d, pre) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const rel = pre ? pre + '/' + e.name : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), rel);
      else if (e.isFile()) out.push(rel);
    }
  };
  walk(dir, '');
  return out.sort();
}

function snap(dir) {
  const m = snapshotDir(dir);
  m.delete('meta.json');
  return m;
}

const text = (e) => (e == null ? null : e.content ?? null);
const same = (a, b) => a && b && a.hash === b.hash;

export function computeDiff(before, after) {
  const removed = new Map();
  const added = new Map();
  const out = [];
  for (const [rel, e] of before) if (!after.has(rel)) removed.set(rel, e);
  for (const [rel, e] of after) if (!before.has(rel)) added.set(rel, e);
  const movedFrom = new Map();
  const used = new Set();
  for (const [rel, e] of added) {
    for (const [r2, e2] of removed) {
      if (used.has(r2)) continue;
      if (same(e, e2)) { used.add(r2); movedFrom.set(rel, r2); break; }
    }
  }
  for (const [rel, e] of removed) {
    if (!used.has(rel)) out.push({ type: 'removed', path: rel, before: text(e) });
  }
  for (const [rel, e] of after) {
    if (before.has(rel)) {
      const b = before.get(rel);
      if (!same(b, e)) out.push({ type: 'modified', path: rel, before: text(b), after: text(e) });
    } else if (movedFrom.has(rel)) {
      out.push({ type: 'moved', path: rel, fromPath: movedFrom.get(rel), after: text(e) });
    } else {
      out.push({ type: 'added', path: rel, after: text(e) });
    }
  }
  const order = { modified: 0, added: 1, moved: 2, removed: 3 };
  return out.sort((a, b) => order[a.type] - order[b.type] || a.path.localeCompare(b.path));
}

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };

export function createApp({ varDir } = {}) {
  const runtime = new Runtime({ varDir });
  const gateway = new Gateway({ logFile: path.join(runtime.varDir, 'gateway-calls.jsonl') });
  runtime.ensureHome();
  if (isEmpty(runtime.homeDir)) seedWorkspace(runtime.homeDir);

  const json = (res, status, obj) => {
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
    res.end(body);
  };
  const readBody = (req) => new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
  const parse = async (req) => { try { return JSON.parse((await readBody(req)) || '{}'); } catch { return {}; } };

  function baselineFor(rehearsal) {
    return snap(runtime.checkpointDir(rehearsal.checkpointId));
  }

  function modes() {
    const sprite = runtime.mode === 'sprite';
    return {
      runtime: runtime.mode,
      runtimeLabel: sprite ? 'Sprite runtime' : 'Local simulation of a Sprite',
      gateway: gateway.mode,
      gatewayLabel: gateway.mode === 'sprites' ? 'Sprites connector gateway' : 'Mock gateway (stands in for the Sprites gateway)',
      modelLive: gateway.mode === 'sprites' ? !!process.env.MODEL_CONNECTION_ID : !!(process.env.NVIDIA_API_KEY && process.env.UNDERSTUDY_LIVE_MODEL === '1'),
      freePlanner: (gateway.mode === 'sprites' ? !!process.env.MODEL_CONNECTION_ID : !!(process.env.NVIDIA_API_KEY && process.env.UNDERSTUDY_LIVE_MODEL === '1')) ? 'model' : 'rules',
      githubConnection: gateway.mode === 'sprites' ? (process.env.GITHUB_CONNECTION_ID || null) : null,
      forkLabel: sprite ? 'Understudy copy on this Sprite (fork-equivalent)' : 'Understudy fork (simulated)',
      sandbox: publicSandboxInfo(),
    };
  }

  async function rehearse(body) {
    const { task, instruction } = body;
    runtime.ensureHome();
    const cp = runtime.createCheckpoint('before rehearsal: ' + task);
    const fork = runtime.createFork(cp.id);
    const gatewayCalls = [];
    const askModel = async (prompt) => {
      const files = listFiles(fork.path).map((f) => {
        let c = '';
        try { c = fs.readFileSync(path.join(fork.path, f), 'utf8').slice(0, 1500); } catch {}
        return '### ' + f + '\n' + c;
      }).join('\n\n');
      const full = 'You are Understudy, an agent that edits files in a personal workspace. Reply with JSON only: {"plan":[...]}. Each operation is exactly one of: {"op":"write","path":"<file>","content":"<the complete new content of the file>"}; {"op":"move","from":"<existing file>","path":"<destination path including the file name>"}; {"op":"delete","path":"<file>"}. A write replaces the whole file, so when editing an existing file include its unchanged parts too. For a move or rename, put the existing file in "from" and the destination in "path"; if the destination is a folder, include the file name. Use one separate object for each operation, and never repeat a key inside an object. Paths are relative to the workspace. Never use absolute paths or "..". If you edit JavaScript code (.mjs/.js) in project/ or another folder that has *.test.mjs files, Understudy will automatically run node --test inside an isolated Linux namespace sandbox and block promotion if any test fails.\n\nWorkspace files:\n' + files + '\n\nInstruction: ' + prompt;
      const modelProvider = process.env.MODEL_PROVIDER || 'model';
      const modelPath = process.env.MODEL_CHAT_PATH || 'chat/completions';
      const payload = { messages: [{ role: 'user', content: full }], temperature: 0 };
      if (process.env.MODEL_NAME) payload.model = process.env.MODEL_NAME;
      if (process.env.MODEL_DISABLE_THINKING === '1') payload.chat_template_kwargs = { enable_thinking: false };
      payload.max_tokens = Number(process.env.MODEL_MAX_TOKENS || 4000);
      const result = await gateway.call(modelProvider, process.env.MODEL_CONNECTION_ID || 'model', modelPath, 'POST', payload);
      gatewayCalls.push({ provider: modelProvider, method: 'POST', path: modelPath, status: result.status });
      const b = result.body;
      if (b && typeof b === 'object') {
        if (b.reply) return b.reply;
        if (b.choices?.[0]?.message?.content) return b.choices[0].message.content;
      }
      if (typeof b === 'string') {
        try { const j = JSON.parse(b); return j.choices?.[0]?.message?.content ?? b; } catch { return b; }
      }
      return String(b);
    };

    // Read-only connector call during rehearsal: look at a public repo as a harmless reference.
    let reference = null;
    if (body.reference !== false) {
      reference = await githubReference(gatewayCalls);
    }

    const modelConfigured = gateway.mode === 'sprites'
      ? !!process.env.MODEL_CONNECTION_ID
      : !!(process.env.NVIDIA_API_KEY && process.env.UNDERSTUDY_LIVE_MODEL === '1');
    const result = task === 'github-import'
      ? await rehearseGithubImport(fork.path, body, gatewayCalls)
      : await runTask({ root: fork.path, task, instruction, askModel: modelConfigured ? askModel : undefined });
    const diff = computeDiff(snap(runtime.checkpointDir(cp.id)), snap(fork.path));
    const id = rid('reh');
    const rehearsal = {
      id, task, instruction: instruction || null,
      status: result.ok ? 'verified' : 'failed',
      checkpointId: cp.id, forkId: fork.id,
      ops: result.ops, verification: result.verification, diff,
      message: result.message || null,
      gatewayCalls,
      reference,
      planner: result.planner || null,
      source: result.source || null,
      sandboxRun: result.sandboxRun || null,
      external: [],
      createdAt: now(),
    };
    if (body.external && typeof body.external === 'object') {
      const extId = rid('ext');
      const action = {
        id: extId, rehearsalId: id,
        provider: String(body.external.provider || 'github'),
        method: String(body.external.method || 'POST'),
        path: String(body.external.path || ''),
        summary: String(body.external.summary || 'External action'),
        status: 'held',
        createdAt: now(),
      };
      runtime.pendingExternalActions[extId] = action;
      rehearsal.external.push(extId);
      runtime.appendEvent('external.held', { id: extId, summary: action.summary });
    }
    runtime.rehearsals[id] = rehearsal;
    runtime._saveState();
    runtime.appendEvent('rehearsal.create', { id, task, status: rehearsal.status, changes: diff.length });
    return rehearsal;
  }

  function promote(id) {
    const rehearsal = runtime.rehearsals[id];
    if (!rehearsal) return { status: 404, body: { error: 'rehearsal not found' } };
    if (rehearsal.status === 'promoted' || rehearsal.status === 'discarded') return { status: 400, body: { error: 'rehearsal already ' + rehearsal.status } };
    if (rehearsal.status === 'failed') return { status: 409, body: { error: 'rehearsal failed verification; discard it instead' } };
    const forkRoot = runtime.forkPath(rehearsal.forkId);
    if (!fs.existsSync(forkRoot)) return { status: 410, body: { error: 'understudy fork no longer exists' } };
    // Conflict check: if home changed since the rehearsal checkpoint, refuse rather than overwrite silently.
    const base = baselineFor(rehearsal);
    const homeNow = snap(runtime.homeDir);
    const drift = computeDiff(base, homeNow);
    if (drift.length) return { status: 409, body: { error: 'The real desk changed since this rehearsal started. Discard it and rehearse again.', drift: drift.map((d) => d.path) } };
    const pre = runtime.createCheckpoint('before promote: ' + rehearsal.task);
    for (const entry of rehearsal.diff || []) {
      if (entry.type === 'added' || entry.type === 'modified' || entry.type === 'moved') {
        runtime.writeHomeFile(entry.path, fs.readFileSync(safeJoin(forkRoot, entry.path)));
        if (entry.type === 'moved') runtime.deleteHomeFile(entry.fromPath);
      } else if (entry.type === 'removed') {
        runtime.deleteHomeFile(entry.path);
      }
    }
    runtime.deleteFork(rehearsal.forkId);
    rehearsal.status = 'promoted';
    rehearsal.promotedAt = now();
    rehearsal.prePromoteCheckpoint = pre.id;
    for (const extId of rehearsal.external || []) {
      const a = runtime.pendingExternalActions[extId];
      if (a && a.status === 'held') { a.status = 'awaiting_confirmation'; runtime.appendEvent('external.awaiting_confirmation', { id: extId }); }
    }
    runtime._saveState();
    runtime.appendEvent('rehearsal.promote', { id, task: rehearsal.task, prePromoteCheckpoint: pre.id });
    return { status: 200, body: { rehearsal, checkpoint: pre } };
  }

  // A bare mention of a key name (for example in documentation) is not a leak.
  // Flag it only when the name is given a value that looks like a real credential.
  function assignedKey(content, name) {
    const re = new RegExp(name + '["\']?\s*[:=]\s*["\']?([^\s"\',;)]+)', 'g');
    let m;
    while ((m = re.exec(content))) {
      const v = m[1];
      if (v.length >= 16 && !/^(process|os|env|your|the|<|\$|\{|\(|example|xxx|\.\.\.)/i.test(v) && /[0-9]/.test(v) && /[A-Za-z]/.test(v)) return true;
    }
    return false;
  }

  function isolation() {
    const results = [];
    let credentialFound = false;
    let keyLikeFound = false;
    const scanText = (target, file, content) => {
      if (content.includes(MOCK_CREDENTIAL)) { credentialFound = true; results.push({ target, file, kind: 'gateway credential', found: true }); }
      for (const name of KEY_LIKE_NAMES) if (assignedKey(content, name)) { keyLikeFound = true; results.push({ target, file, kind: name + ' with a value', found: true }); }
    };
    const locs = [
      ['home workspace', runtime.homeDir],
      ['understudy forks', runtime.forksDir],
      ['checkpoints', runtime.checkpointsDir],
    ];
    let scanned = 0;
    for (const [label, dir] of locs) for (const f of listFiles(dir)) {
      scanned++;
      try { scanText(label, f, fs.readFileSync(path.join(dir, f), 'utf8')); } catch {}
    }
    for (const file of [runtime.stateFile, runtime.eventsFile]) {
      try { scanText(path.basename(file), path.basename(file), fs.readFileSync(file, 'utf8')); scanned++; } catch {}
    }
    // The Sprite's own environment: the agent never reads provider keys, but check whether any are present in this process.
    const envKeysPresent = KEY_LIKE_NAMES.filter((n) => !!process.env[n]);
    return {
      credentialFound,
      keyLikeFound,
      filesScanned: scanned,
      results: results.length ? results : [
        { target: 'all scanned locations', kind: 'gateway credential', found: false },
        { target: 'all scanned locations', kind: 'key-like names', found: false },
      ],
      locationsScanned: [...locs.map((l) => l[0]), 'state.json', 'events.jsonl'],
      envKeysPresentInProcess: envKeysPresent,
      note: gateway.mode === 'sprites'
        ? 'Calls go through the Sprites gateway, which attaches the credential outside the Sprite.'
        : 'Mock gateway holds a stand-in credential in memory only. On a real Sprite the credential is held by the Fly gateway.',
      sandbox: publicSandboxInfo(),
      gatewayCalls: gateway.getCallLog(),
    };
  }


  const asJson = (b) => { if (b && typeof b === 'object') return b; try { return JSON.parse(String(b)); } catch { return null; } };

  // Read-only GitHub reference through the connector: who the connector acts as, and that
  // account's recently updated repositories. Only GET requests are made.
  async function githubReference(gatewayCalls) {
    const conn = process.env.GITHUB_CONNECTION_ID || 'github';
    const ref = { provider: 'github', connectionId: conn, via: gateway.mode === 'sprites' ? 'Sprites connector gateway' : 'mock gateway', readOnly: true };
    const me = await gateway.call('github', conn, '/user', 'GET');
    gatewayCalls.push({ provider: 'github', method: 'GET', path: '/user', status: me.status });
    const meJson = me.ok ? asJson(me.body) : null;
    if (meJson && meJson.login) {
      ref.account = { login: meJson.login, id: meJson.id, publicRepos: meJson.public_repos };
      const rp = '/user/repos?sort=updated&per_page=5';
      const repos = await gateway.call('github', conn, rp, 'GET');
      gatewayCalls.push({ provider: 'github', method: 'GET', path: rp, status: repos.status });
      const list = repos.ok ? asJson(repos.body) : null;
      if (Array.isArray(list)) {
        ref.repos = list.map((r) => ({ fullName: r.full_name, private: !!r.private, updatedAt: r.updated_at, url: r.html_url }));
      }
    } else {
      ref.error = 'GitHub connector returned ' + me.status + (gateway.mode === 'sprites' && !process.env.GITHUB_CONNECTION_ID ? ' (no connection configured)' : '');
    }
    // Public project the agent is built on, as a harmless reference.
    const gh = await gateway.call('github', conn, '/repos/superfly/sprites-js', 'GET');
    gatewayCalls.push({ provider: 'github', method: 'GET', path: '/repos/superfly/sprites-js', status: gh.status });
    const ghJson = gh.ok ? asJson(gh.body) : null;
    if (ghJson && ghJson.full_name) ref.project = { fullName: ghJson.full_name, stars: ghJson.stargazers_count, pushedAt: ghJson.pushed_at };
    ref.ok = !!ref.account || !!ref.project;
    return ref;
  }

  // ---- desk file management (user imports and edits their own files) ----
  const MAX_FILE_BYTES = 256 * 1024;
  const MAX_IMPORT_FILES = 50;
  const TEXT_EXT = new Set(['txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'yaml', 'yml', 'toml', 'ini', 'log', 'html', 'css', 'js', 'mjs', 'ts', 'xml', 'rst', 'org']);

  function checkDeskPath(rel) {
    if (typeof rel !== 'string') throw new Error('path is required');
    let p = rel.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!p) throw new Error('path is required');
    if (p.length > 200) throw new Error('path is too long');
    if (/[\0-\x1f]/.test(p)) throw new Error('path contains control characters');
    safeJoin(runtime.homeDir, p);
    const parts = p.split('/');
    if (parts.some((x) => x === '' || x === '.')) throw new Error('path has an empty segment');
    if (parts.some((x) => x.startsWith('.'))) throw new Error('hidden files are not allowed');
    const base = parts[parts.length - 1];
    const ext = base.includes('.') ? base.split('.').pop().toLowerCase() : '';
    if (!TEXT_EXT.has(ext)) throw new Error('only text files are allowed (' + [...TEXT_EXT].join(', ') + '): ' + p);
    return p;
  }
  function checkText(content, p) {
    if (typeof content !== 'string') throw new Error('content must be text: ' + p);
    if (content.includes('\0')) throw new Error('binary content is not allowed: ' + p);
    if (Buffer.byteLength(content, 'utf8') > MAX_FILE_BYTES) throw new Error('file is larger than 256 KB: ' + p);
  }
  const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
  const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

  function importFiles(body) {
    const items = Array.isArray(body.files) ? body.files : (body.path !== undefined ? [{ path: body.path, content: body.content }] : []);
    if (!items.length) return { status: 400, body: { error: 'no files to import' } };
    if (items.length > MAX_IMPORT_FILES) return { status: 400, body: { error: 'at most ' + MAX_IMPORT_FILES + ' files per import' } };
    const overwrite = body.overwrite === true;
    const prepared = [];
    const errors = [];
    const seen = new Set();
    for (const it of items) {
      try {
        const p = checkDeskPath(it && it.path);
        checkText(it.content, p);
        if (seen.has(p)) throw new Error('duplicate path in import: ' + p);
        seen.add(p);
        const full = safeJoin(runtime.homeDir, p);
        if (isDir(full)) throw new Error('a folder already has that name: ' + p);
        if (isFile(full) && !overwrite) throw new Error('already exists (tick replace to overwrite): ' + p);
        prepared.push({ path: p, content: it.content, full, replaced: isFile(full) });
      } catch (err) { errors.push(String(err.message || err)); }
    }
    if (errors.length) return { status: 400, body: { error: errors.join('; '), errors } };
    runtime.ensureHome();
    const cp = runtime.createCheckpoint('before import: ' + prepared.map((f) => f.path).join(', ').slice(0, 120));
    for (const f of prepared) {
      fs.mkdirSync(path.dirname(f.full), { recursive: true });
      fs.writeFileSync(f.full, f.content);
    }
    runtime.appendEvent('desk.import', { paths: prepared.map((f) => f.path), checkpoint: cp.id });
    return { status: 200, body: { ok: true, imported: prepared.map((f) => ({ path: f.path, replaced: f.replaced, size: Buffer.byteLength(f.content, 'utf8') })), checkpoint: cp.id } };
  }

  function renameDeskFile(body) {
    let from, to;
    try { from = checkDeskPath(body.from); to = checkDeskPath(body.to); } catch (err) { return { status: 400, body: { error: String(err.message || err) } }; }
    const src = safeJoin(runtime.homeDir, from);
    const dst = safeJoin(runtime.homeDir, to);
    if (!isFile(src)) return { status: 404, body: { error: 'file not found: ' + from } };
    if (from === to) return { status: 400, body: { error: 'new path is the same as the current path' } };
    if (fs.existsSync(dst) && body.overwrite !== true) return { status: 409, body: { error: 'already exists: ' + to } };
    if (isDir(dst)) return { status: 409, body: { error: 'a folder already has that name: ' + to } };
    const cp = runtime.createCheckpoint('before rename: ' + from + ' -> ' + to);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.renameSync(src, dst);
    runtime.appendEvent('desk.rename', { from, to, checkpoint: cp.id });
    return { status: 200, body: { ok: true, from, to, checkpoint: cp.id } };
  }

  function deleteDeskFile(body) {
    let p;
    try { p = checkDeskPath(body.path); } catch (err) { return { status: 400, body: { error: String(err.message || err) } }; }
    const full = safeJoin(runtime.homeDir, p);
    if (!isFile(full)) return { status: 404, body: { error: 'file not found: ' + p } };
    const cp = runtime.createCheckpoint('before delete: ' + p);
    fs.rmSync(full, { force: true });
    runtime.appendEvent('desk.delete', { path: p, checkpoint: cp.id });
    return { status: 200, body: { ok: true, path: p, checkpoint: cp.id } };
  }


  // ---- GitHub browsing and import (read-only through the connector) ----
  const ghConn = () => process.env.GITHUB_CONNECTION_ID || 'github';
  const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
  const GH_TEXT_EXT = new Set(['txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'yaml', 'yml', 'toml', 'ini', 'log', 'html', 'css', 'js', 'mjs', 'ts', 'xml', 'rst', 'org']);
  const GH_MAX_BYTES = 256 * 1024;

  async function ghGet(p, gatewayCalls) {
    const r = await gateway.call('github', ghConn(), p, 'GET');
    if (gatewayCalls) gatewayCalls.push({ provider: 'github', method: 'GET', path: p, status: r.status });
    return { status: r.status, ok: r.ok, json: asJson(r.body) };
  }
  const ghErr = (r, what) => r.status === 404 ? what + ' not found, or private and not visible to the connector' : 'GitHub returned ' + r.status + ' for ' + what;
  function repoSummary(x) {
    return { fullName: x.full_name, private: !!x.private, description: x.description || '', defaultBranch: x.default_branch, updatedAt: x.updated_at, url: x.html_url };
  }

  async function ghRepos(q) {
    const calls = [];
    const query = (q.get('q') || '').trim();
    const includePrivate = q.get('include_private') === '1';
    if (query) {
      if (REPO_RE.test(query)) {
        const r = await ghGet('/repos/' + query, calls);
        if (!r.ok || !r.json) return { status: r.status === 404 ? 404 : 502, body: { error: ghErr(r, query), calls } };
        const repo = r.json;
        if (repo.private && !includePrivate) return { status: 403, body: { error: query + ' is private. Tick "Include private repositories" to open it.', private: true, calls } };
        return { status: 200, body: { repos: [repoSummary(repo)], calls } };
      }
      const sp = '/search/repositories?per_page=12&q=' + encodeURIComponent(query + (includePrivate ? '' : ' is:public'));
      const r = await ghGet(sp, calls);
      if (!r.ok || !r.json) return { status: 502, body: { error: ghErr(r, 'search'), calls } };
      let items = Array.isArray(r.json.items) ? r.json.items : [];
      if (!includePrivate) items = items.filter((x) => !x.private);
      return { status: 200, body: { repos: items.map(repoSummary), calls } };
    }
    const rp = includePrivate ? '/user/repos?sort=updated&per_page=30' : '/user/repos?sort=updated&per_page=30&visibility=public';
    const r = await ghGet(rp, calls);
    if (!r.ok || !Array.isArray(r.json)) return { status: 502, body: { error: ghErr(r, 'your repositories'), calls } };
    let items = r.json;
    if (!includePrivate) items = items.filter((x) => !x.private);
    return { status: 200, body: { repos: items.map(repoSummary), calls } };
  }

  async function ghTree(q) {
    const calls = [];
    const repo = (q.get('repo') || '').trim();
    if (!REPO_RE.test(repo)) return { status: 400, body: { error: 'repo must look like owner/name' } };
    const includePrivate = q.get('include_private') === '1';
    const meta = await ghGet('/repos/' + repo, calls);
    if (!meta.ok || !meta.json) return { status: meta.status === 404 ? 404 : 502, body: { error: ghErr(meta, repo), calls } };
    if (meta.json.private && !includePrivate) return { status: 403, body: { error: repo + ' is private. Tick "Include private repositories" to open it.', private: true, calls } };
    const ref = (q.get('ref') || meta.json.default_branch || 'main').trim();
    if (!/^[A-Za-z0-9_./-]+$/.test(ref) || ref.includes('..')) return { status: 400, body: { error: 'bad ref' } };
    const tp = '/repos/' + repo + '/git/trees/' + encodeURIComponent(ref) + '?recursive=1';
    const t = await ghGet(tp, calls);
    if (!t.ok || !t.json || !Array.isArray(t.json.tree)) return { status: t.status === 404 ? 404 : 502, body: { error: ghErr(t, 'files of ' + repo), calls } };
    const files = t.json.tree.filter((e) => e.type === 'blob').map((e) => {
      const base = e.path.split('/').pop();
      const ext = base.includes('.') ? base.split('.').pop().toLowerCase() : '';
      const text = GH_TEXT_EXT.has(ext) || /^(readme|license|changelog)$/i.test(base);
      return { path: e.path, size: e.size || 0, text, importable: text && (e.size || 0) <= GH_MAX_BYTES && !e.path.split('/').some((x) => x.startsWith('.')) };
    });
    return { status: 200, body: { repo: repoSummary(meta.json), ref, truncated: !!t.json.truncated, files, calls } };
  }

  async function rehearseGithubImport(root, body, gatewayCalls) {
    const ops = [];
    const verification = [];
    const repo = String(body.repo || '').trim();
    const paths = Array.isArray(body.paths) ? body.paths.map(String) : [];
    const fail = (message) => ({ ok: false, message, ops, verification: [{ check: 'GitHub import', pass: false, detail: message }] });
    if (!REPO_RE.test(repo)) return fail('Choose a repository like owner/name.');
    if (!paths.length) return fail('Select at least one file to import.');
    if (paths.length > 20) return fail('Import at most 20 files at a time.');
    const meta = await ghGet('/repos/' + repo, gatewayCalls);
    if (!meta.ok || !meta.json) return fail(ghErr(meta, repo));
    if (meta.json.private && body.includePrivate !== true) return fail(repo + ' is private. Tick "Include private repositories" to import from it.');
    const ref = String(body.ref || meta.json.default_branch || 'main');
    if (!/^[A-Za-z0-9_./-]+$/.test(ref) || ref.includes('..')) return fail('bad ref');
    let dest = String(body.dest || '').trim().replace(/^\/+|\/+$/g, '');
    if (!dest) dest = 'github/' + repo.split('/')[1];
    try { safeJoin(root, dest); } catch (e) { return fail('destination folder: ' + e.message); }
    if (dest.split('/').some((x) => x.startsWith('.'))) return fail('destination folder cannot be hidden');

    const results = [];
    for (const p of paths) {
      try {
        if (p.startsWith('/') || p.split('/').includes('..') || p.split('/').some((x) => x === '' || x.startsWith('.'))) throw new Error('unsafe path');
        const cp = '/repos/' + repo + '/contents/' + p.split('/').map(encodeURIComponent).join('/') + '?ref=' + encodeURIComponent(ref);
        const r = await ghGet(cp, gatewayCalls);
        if (!r.ok || !r.json) throw new Error(ghErr(r, p));
        if (Array.isArray(r.json) || r.json.type !== 'file') throw new Error('not a file');
        if (r.json.encoding !== 'base64' || typeof r.json.content !== 'string') throw new Error('file is too large to read through the contents API');
        const buf = Buffer.from(r.json.content, 'base64');
        if (buf.length > GH_MAX_BYTES) throw new Error('larger than 256 KB');
        if (buf.includes(0)) throw new Error('binary file');
        const text = buf.toString('utf8');
        const target = dest + '/' + p;
        const full = safeJoin(root, target);
        if (fs.existsSync(full) && body.overwrite !== true) throw new Error('already on the desk: ' + target);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, text);
        ops.push({ op: 'write', path: target, ts: now(), source: repo + '@' + ref + ':' + p });
        results.push({ file: p, target, pass: true, bytes: buf.length });
      } catch (err) {
        results.push({ file: p, pass: false, detail: String(err.message || err) });
      }
    }
    const passed = results.filter((x) => x.pass).length;
    verification.push({ check: 'repository read through the GitHub connector (GET only)', pass: true, detail: repo + '@' + ref + (meta.json.private ? ' (private)' : ' (public)') });
    verification.push({ check: 'selected files fetched and written only inside the understudy', pass: passed === results.length, detail: JSON.stringify(results) });
    const ok = passed === results.length && passed > 0;
    return { ok, message: ok ? null : 'Some files could not be imported: ' + results.filter((x) => !x.pass).map((x) => x.file + ' (' + x.detail + ')').join('; '), ops, verification, source: { repo, ref, private: !!meta.json.private, dest } };
  }

  async function handle(req, res) {
    const u = new URL(req.url || '/', 'http://localhost');
    const pathname = decodeURIComponent(u.pathname);
    const method = req.method || 'GET';
    const peek = u.searchParams.get('peek') === '1' || req.headers['x-understudy-peek'] === '1';

    try {
      if ((method === 'GET' || method === 'HEAD') && !pathname.startsWith('/api/') && !pathname.startsWith('/gateway/')) {
        const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const full = path.normalize(path.join(PUBLIC, rel));
        if (!full.startsWith(PUBLIC)) return json(res, 400, { error: 'bad path' });
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
          return res.end(fs.readFileSync(full));
        }
        return json(res, 404, { error: 'not found' });
      }

      if (pathname === '/gateway/list' || pathname.startsWith('/gateway/')) {
        if (gateway.mode !== 'mock') return json(res, 404, { error: 'mock gateway disabled' });
        if (pathname === '/gateway/list') return json(res, 200, gateway.list());
        const segs = pathname.split('/').filter(Boolean);
        const provider = segs[1];
        const connectionId = segs[2] || 'default';
        const requestPath = '/' + segs.slice(3).join('/');
        const body = method === 'GET' ? undefined : await parse(req);
        const result = await gateway.call(provider, connectionId, requestPath, method, body);
        return json(res, result.status || 200, result.body ?? result);
      }

      if (!pathname.startsWith('/api/')) return json(res, 404, { error: 'not found' });

      // Sleep/wake: any real request wakes the Sprite. Peek requests (UI polling) do not.
      const isSleepCall = method === 'POST' && pathname === '/api/sleep';
      if (!peek && !isSleepCall) runtime.ensureAwake(pathname);

      if (method === 'GET' && pathname === '/api/github/repos') {
        const r = await ghRepos(u.searchParams);
        return json(res, r.status, r.body);
      }
      if (method === 'GET' && pathname === '/api/github/tree') {
        const r = await ghTree(u.searchParams);
        return json(res, r.status, r.body);
      }

      if (method === 'POST' && pathname === '/api/files/import') {
        const r = importFiles(await parse(req));
        return json(res, r.status, r.body);
      }
      if (method === 'POST' && pathname === '/api/files/rename') {
        const r = renameDeskFile(await parse(req));
        return json(res, r.status, r.body);
      }
      if (method === 'POST' && pathname === '/api/files/delete') {
        const r = deleteDeskFile(await parse(req));
        return json(res, r.status, r.body);
      }

      if (method === 'GET' && pathname === '/api/state') {
        return json(res, 200, {
          ...modes(),
          sprite: { status: runtime.spriteStatus, lastWake: runtime.wakeEvents[runtime.wakeEvents.length - 1] || null },
          wakeEvents: runtime.wakeEvents,
          workspace: { type: 'directory', path: '', children: runtime.listHome() },
          checkpoints: runtime.listCheckpoints(),
          rehearsals: Object.values(runtime.rehearsals).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))),
          events: runtime.listEvents(80),
          pendingExternalActions: Object.values(runtime.pendingExternalActions),
        });
      }

      if (method === 'GET' && pathname === '/api/file') {
        const rel = u.searchParams.get('path') || '';
        const which = u.searchParams.get('fork');
        try {
          let content;
          if (which) {
            const r = runtime.rehearsals[which];
            if (!r) return json(res, 404, { error: 'rehearsal not found' });
            content = fs.readFileSync(safeJoin(runtime.forkPath(r.forkId), rel), 'utf8');
          } else content = runtime.readHomeFile(rel);
          return json(res, 200, { path: rel, content, size: Buffer.byteLength(content, 'utf8') });
        } catch (err) {
          const msg = String(err.message || err);
          const bad = /traversal|absolute|invalid|outside/.test(msg);
          return json(res, bad ? 400 : 404, { error: bad ? msg : 'file not found' });
        }
      }

      if (method === 'POST' && pathname === '/api/rehearse') {
        const body = await parse(req);
        if (!body.task) return json(res, 400, { error: 'task is required' });
        if (!['code-break', 'code-fix', 'letter', 'tidy', 'budget', 'free', 'github-import'].includes(body.task)) return json(res, 400, { error: 'unknown task' });
        const rehearsal = await rehearse(body);
        return json(res, 200, { rehearsal });
      }

      let m;
      if (method === 'POST' && (m = pathname.match(/^\/api\/rehearsals\/([^/]+)\/promote$/))) {
        const r = promote(m[1]);
        return json(res, r.status, r.body);
      }
      if (method === 'POST' && (m = pathname.match(/^\/api\/rehearsals\/([^/]+)\/discard$/))) {
        const rehearsal = runtime.rehearsals[m[1]];
        if (!rehearsal) return json(res, 404, { error: 'rehearsal not found' });
        if (rehearsal.status === 'promoted' || rehearsal.status === 'discarded') return json(res, 400, { error: 'rehearsal already ' + rehearsal.status });
        runtime.deleteFork(rehearsal.forkId);
        rehearsal.status = 'discarded';
        rehearsal.discardedAt = now();
        for (const extId of rehearsal.external || []) {
          const a = runtime.pendingExternalActions[extId];
          if (a) { a.status = 'cancelled'; }
        }
        runtime._saveState();
        runtime.appendEvent('rehearsal.discard', { id: m[1], task: rehearsal.task });
        return json(res, 200, { rehearsal });
      }
      if (method === 'POST' && (m = pathname.match(/^\/api\/checkpoints\/([^/]+)\/restore$/))) {
        try {
          runtime.restoreCheckpoint(m[1]);
        } catch (err) {
          return json(res, 404, { error: String(err.message || err) });
        }
        return json(res, 200, { ok: true, checkpointId: m[1] });
      }
      if (isSleepCall) {
        runtime.spriteStatus = 'asleep';
        runtime._saveState();
        runtime.appendEvent('sprite.sleep', { simulated: runtime.mode !== 'sprite' });
        return json(res, 200, { status: 'asleep' });
      }
      if (method === 'POST' && pathname === '/api/wake') {
        if (runtime.spriteStatus !== 'awake') {
          runtime.spriteStatus = 'awake';
          runtime.wakeEvents.push({ ts: now(), reason: 'manual' });
          runtime.appendEvent('sprite.wake', { reason: 'manual' });
        }
        runtime._saveState();
        return json(res, 200, { status: 'awake' });
      }
      if (method === 'POST' && (m = pathname.match(/^\/api\/external\/([^/]+)\/confirm$/))) {
        const action = runtime.pendingExternalActions[m[1]];
        if (!action) return json(res, 404, { error: 'pending external action not found' });
        if (action.status !== 'awaiting_confirmation') return json(res, 409, { error: 'external action is ' + action.status + '; it can only run after its rehearsal is promoted' });
        action.status = 'recorded';
        action.confirmed = true;
        action.executedAt = now();
        action.note = 'Recorded only. This build does not perform external writes.';
        runtime._saveState();
        runtime.appendEvent('external.confirmed', { id: action.id, summary: action.summary });
        return json(res, 200, { action });
      }
      if (method === 'POST' && pathname === '/api/reset') {
        fs.rmSync(runtime.homeDir, { recursive: true, force: true });
        fs.rmSync(runtime.forksDir, { recursive: true, force: true });
        fs.rmSync(runtime.checkpointsDir, { recursive: true, force: true });
        fs.rmSync(path.join(runtime.varDir, 'gateway-calls.jsonl'), { force: true });
        fs.rmSync(runtime.eventsFile, { force: true });
        gateway.callLog = [];
        seedWorkspace(runtime.homeDir);
        runtime.rehearsals = {};
        runtime.pendingExternalActions = {};
        runtime._saveState();
        runtime.appendEvent('demo.reset', {});
        return json(res, 200, { ok: true, seeded: true });
      }
      if (method === 'GET' && pathname === '/api/isolation') return json(res, 200, isolation());

      return json(res, 404, { error: 'unknown API route' });
    } catch (err) {
      return json(res, 500, { error: String(err && err.message || err) });
    }
  }

  return http.createServer(handle);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 8787);
  createApp().listen(port, '0.0.0.0', () => {
    console.log('Understudy listening on :' + port + ' (runtime=' + (process.env.UNDERSTUDY_RUNTIME || 'local') + ', gateway=' + (process.env.UNDERSTUDY_GATEWAY || 'mock') + ')');
  });
}
