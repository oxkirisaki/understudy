import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ROOT = process.cwd();

function now() { return new Date().toISOString(); }
function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); }
function readJsonFile(file, def) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return def; }
}
function writeJsonFile(file, val) { fs.writeFileSync(file, JSON.stringify(val, null, 2)); }
function hash(content) { return crypto.createHash('sha256').update(content).digest('hex'); }

function safeJoin(root, relPath) {
  if (typeof relPath !== 'string' || relPath === '') throw new Error('invalid path');
  if (path.isAbsolute(relPath)) throw new Error('absolute paths are not allowed');
  const parts = relPath.split(/\\|\//);
  if (parts.includes('..')) throw new Error('path traversal is not allowed');
  const rootNorm = path.normalize(root);
  const joined = path.normalize(path.join(root, relPath));
  if (joined !== rootNorm && !joined.startsWith(rootNorm + path.sep)) {
    throw new Error('path is outside the workspace');
  }
  return joined;
}

function snapshotDir(dir, root = dir) {
  const map = new Map();
  if (!fs.existsSync(dir)) return map;
  function walk(d, relPrefix) {
    const entries = fs.readdirSync(d, { withFileTypes: true });
    for (const entry of entries) {
      const rel = relPrefix ? relPrefix + '/' + entry.name : entry.name;
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) { walk(full, rel); }
      else if (entry.isFile()) {
        let content = null;
        try { content = fs.readFileSync(full, 'utf8'); } catch { content = null; }
        const raw = content === null ? fs.readFileSync(full) : Buffer.from(content, 'utf8');
        map.set(rel, { size: raw.length, hash: hash(raw), content });
      }
    }
  }
  walk(dir, '');
  return map;
}

function statTree(dir, relRoot = '') {
  const entries = [];
  if (!fs.existsSync(dir)) return entries;
  const entriesRaw = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entriesRaw) {
    const rel = relRoot ? relRoot + '/' + entry.name : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      entries.push({ path: rel, type: 'directory', children: statTree(full, rel) });
    } else {
      const stat = fs.statSync(full);
      let content = null;
      if (stat.size <= 65536) {
        try { content = fs.readFileSync(full, 'utf8'); } catch { content = null; }
      }
      entries.push({ path: rel, type: 'file', size: stat.size, content });
    }
  }
  return entries;
}

export class Runtime {
  constructor({ varDir, mode } = {}) {
    this.varDir = varDir || process.env.UNDERSTUDY_VAR_DIR || path.join(ROOT, 'var');
    this.eventsFile = path.join(this.varDir, 'events.jsonl');
    this.stateFile = path.join(this.varDir, 'state.json');
    this.mode = mode || process.env.UNDERSTUDY_RUNTIME || 'local';
    const ws = process.env.UNDERSTUDY_WORKSPACE || '/home/sprite/workspace';
    this.homeDir = this.mode === 'sprite' ? ws : path.join(this.varDir, 'sprites', 'home');
    const spriteRoot = this.mode === 'sprite' ? (path.dirname(ws) || '/home/sprite') : this.varDir;
    this.forksDir = this.mode === 'sprite' ? path.join(spriteRoot, 'understudies') : path.join(this.varDir, 'sprites', 'forks');
    this.checkpointsDir = path.join(this.varDir, 'checkpoints');
    this.rehearsals = {};
    this.pendingExternalActions = {};
    this.spriteStatus = 'awake';
    this.wakeEvents = [];
    this.forkBaselines = {};
    this._loadState();
  }

  _loadState() {
    const st = readJsonFile(this.stateFile, {});
    this.rehearsals = st.rehearsals && typeof st.rehearsals === 'object' ? st.rehearsals : {};
    this.pendingExternalActions = st.pendingExternalActions || {};
    this.spriteStatus = st.spriteStatus || 'awake';
    this.wakeEvents = Array.isArray(st.wakeEvents) ? st.wakeEvents : [];
  }

  _saveState() {
    ensureDir(this.varDir);
    writeJsonFile(this.stateFile, {
      rehearsals: this.rehearsals,
      pendingExternalActions: this.pendingExternalActions,
      spriteStatus: this.spriteStatus,
      wakeEvents: this.wakeEvents,
    });
  }

  appendEvent(type, detail = null) {
    ensureDir(this.varDir);
    const line = JSON.stringify({ ts: now(), type, detail: detail ?? null }) + '\n';
    fs.appendFileSync(this.eventsFile, line);
  }

  ensureAwake(pathname) {
    if (this.spriteStatus === 'asleep') {
      this.spriteStatus = 'awake';
      this.wakeEvents.push({ ts: now(), reason: 'request', path: pathname });
      this._saveState();
      this.appendEvent('sprite.wake', { reason: 'request', path: pathname });
    }
  }

  ensureHome() {
    ensureDir(this.homeDir);
    this.appendEvent('runtime.ensure', { mode: this.mode, home: this.homeDir });
  }

  listHome() { return statTree(this.homeDir); }

  listEvents(limit = 50) {
    try {
      const lines = fs.readFileSync(this.eventsFile, 'utf8').split('\n').filter(Boolean);
      return lines.map(l => JSON.parse(l)).slice(-limit);
    } catch { return []; }
  }

  readHomeFile(relPath) { return fs.readFileSync(safeJoin(this.homeDir, relPath), 'utf8'); }

  writeHomeFile(relPath, content) {
    const p = safeJoin(this.homeDir, relPath);
    ensureDir(path.dirname(p));
    fs.writeFileSync(p, content);
    this.appendEvent('runtime.write', { path: relPath });
  }

  deleteHomeFile(relPath) {
    fs.rmSync(safeJoin(this.homeDir, relPath), { recursive: true, force: true });
    this.appendEvent('runtime.delete', { path: relPath });
  }

  moveHomeFile(src, dst) {
    const sp = safeJoin(this.homeDir, src);
    const dp = safeJoin(this.homeDir, dst);
    ensureDir(path.dirname(dp));
    fs.renameSync(sp, dp);
    this.appendEvent('runtime.move', { from: src, to: dst });
  }

  listCheckpoints() {
    ensureDir(this.checkpointsDir);
    const out = [];
    for (const name of fs.readdirSync(this.checkpointsDir)) {
      const cpDir = path.join(this.checkpointsDir, name);
      try { if (!fs.statSync(cpDir).isDirectory()) continue; } catch { continue; }
      let comment = '';
      let spriteCheckpointId = null;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(cpDir, 'meta.json'), 'utf8'));
        comment = meta.comment || '';
        spriteCheckpointId = meta.spriteCheckpointId || null;
      } catch {}
      out.push({ id: name, ts: fs.statSync(cpDir).mtimeMs, comment, ...(spriteCheckpointId ? { spriteCheckpointId } : {}) });
    }
    out.sort((a, b) => b.ts - a.ts);
    return out;
  }

  checkpointDir(id) { return path.join(this.checkpointsDir, id); }
  forkPath(id) { return path.join(this.forksDir, id); }

  createCheckpoint(comment) {
    this.ensureHome();
    let spriteCheckpoint = null;
    if (this.mode === 'sprite') {
      // Real Sprites checkpoint of the whole disk, taken from inside the Sprite.
      try {
        const out = execFileSync('sprite-env', ['checkpoints', 'create', '--comment', comment], { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] });
        const raw = String(out).trim();
        let localId = null;
        try { const parsed = JSON.parse(raw); localId = parsed.local_id || parsed.checkpoint?.local_id || null; } catch {}
        if (!localId) { const m = raw.match(/\b(v\d+)\b/); if (m) localId = m[1]; }
        spriteCheckpoint = { ok: true, localId, output: raw.slice(0, 300) };
      } catch (err) {
        spriteCheckpoint = { ok: false, error: String(err.code || err.message || err).slice(0, 200) };
      }
    }
    const id = 'cp-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex');
    const dir = this.checkpointDir(id);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.cpSync(this.homeDir, dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ comment, ts: now(), spriteCheckpointId: spriteCheckpoint?.localId || null }));
    this.appendEvent('checkpoint.create', { id, comment, ...(spriteCheckpoint ? { spriteCheckpoint } : {}) });
    return { id, ts: now(), comment, spriteCheckpoint };
  }

  restoreCheckpoint(id) {
    const cpDir = this.checkpointDir(id);
    if (!fs.existsSync(cpDir)) throw new Error('checkpoint not found');
    this.ensureHome();
    fs.rmSync(this.homeDir, { recursive: true, force: true });
    fs.cpSync(cpDir, this.homeDir, { recursive: true });
    fs.rmSync(path.join(this.homeDir, 'meta.json'), { force: true });
    this.appendEvent('checkpoint.restore', { id });
    return { id };
  }

  createFork(checkpointId) {
    const cpDir = this.checkpointDir(checkpointId);
    if (!fs.existsSync(cpDir)) throw new Error('checkpoint not found');
    ensureDir(this.forksDir);
    const id = 'fork-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex');
    const dest = this.forkPath(id);
    fs.cpSync(cpDir, dest, { recursive: true });
    fs.rmSync(path.join(dest, 'meta.json'), { force: true });
    this.forkBaselines[id] = snapshotDir(dest);
    this.appendEvent('fork.create', { id, from: checkpointId });
    return { id, path: dest };
  }

  deleteFork(id) {
    const p = this.forkPath(id);
    if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
    delete this.forkBaselines[id];
    this.appendEvent('fork.delete', { id });
  }
}

export { snapshotDir, statTree, safeJoin };
