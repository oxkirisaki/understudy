import { describe, test } from 'node:test';
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { spawnApp, fetchJson, homeDir, forksDir } from './_setup.mjs';
import os from 'node:os';

function treeOf(state) { return JSON.stringify(state.body.workspace); }

describe('HTTP API — rehearsal isolates home', async (t) => {
  test('rehearsal does not modify home workspace', async () => {
    const { app, base, dir, close } = await spawnApp();
    try {
      const reset = await fetchJson(base, '/api/reset', { method: 'POST' });
      assert.strictEqual(reset.status, 200);
      const before = await fetchJson(base, '/api/state');
      const beforeTree = treeOf(before);
      const res = await fetchJson(base, '/api/rehearse', { method: 'POST', body: { task: 'letter' } });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      const rehearsal = res.body.rehearsal;
      assert.ok(rehearsal.id);
      assert.ok(rehearsal.checkpointId);
      assert.ok(rehearsal.forkId);
      assert.ok(['verified', 'failed'].includes(rehearsal.status));
      assert.ok(fs.existsSync(path.join(forksDir(dir), rehearsal.forkId)));
      const after = await fetchJson(base, '/api/state');
      assert.strictEqual(treeOf(after), beforeTree, 'home workspace must not change during rehearsal');
    } finally { await close(); }
  });

  test('promote applies fork changes to home and creates a pre-promote checkpoint', async () => {
    const { app, base, dir, close } = await spawnApp();
    try {
      await fetchJson(base, '/api/reset', { method: 'POST' });
      const before = await fetchJson(base, '/api/state');
      const checkpointsBefore = before.body.checkpoints.length;
      const res = await fetchJson(base, '/api/rehearse', { method: 'POST', body: { task: 'letter' } });
      assert.strictEqual(res.status, 200);
      const rehearsal = res.body.rehearsal;
      const promote = await fetchJson(base, `/api/rehearsals/${rehearsal.id}/promote`, { method: 'POST' });
      assert.strictEqual(promote.status, 200, JSON.stringify(promote.body));
      assert.ok(promote.body.checkpoint, 'pre-promote checkpoint must be created');
      const after = await fetchJson(base, '/api/state');
      const homeFiles = after.body.workspace.children || [];
      const rels = (function collect(nodes, out = []) { for (const n of nodes) { if (n.type === 'file') out.push(n.path); if (n.children) collect(n.children, out); } return out; })(homeFiles, []);
      assert.ok(rels.includes('drafts/year-end-letter.md'), 'promoted file must appear in home');
      assert.ok(!rels.includes('notes/year-end.md'), 'moved note must be gone from home');
      assert.ok(rels.includes('archive/year-end-notes.md'), 'archived note must appear in home');
      assert.strictEqual(after.body.checkpoints.length, checkpointsBefore + 2, 'rehearsal checkpoint + pre-promote checkpoint must exist');
      const promoted = after.body.rehearsals.find((r) => r.id === rehearsal.id);
      assert.strictEqual(promoted.status, 'promoted');
      assert.ok(!fs.existsSync(path.join(forksDir(dir), rehearsal.forkId)), 'fork removed after promote');
    } finally { await close(); }
  });

  test('discard leaves home unchanged and removes fork', async () => {
    const { app, base, dir, close } = await spawnApp();
    try {
      await fetchJson(base, '/api/reset', { method: 'POST' });
      const before = await fetchJson(base, '/api/state');
      const res = await fetchJson(base, '/api/rehearse', { method: 'POST', body: { task: 'budget' } });
      assert.strictEqual(res.status, 200);
      const rehearsal = res.body.rehearsal;
      const forkId = rehearsal.forkId;
      const discard = await fetchJson(base, `/api/rehearsals/${rehearsal.id}/discard`, { method: 'POST' });
      assert.strictEqual(discard.status, 200);
      assert.strictEqual(discard.body.rehearsal.status, 'discarded');
      const after = await fetchJson(base, '/api/state');
      assert.strictEqual(treeOf(after), treeOf(before), 'home must be unchanged after discard');
      assert.ok(!fs.existsSync(path.join(forksDir(dir), forkId)), 'fork must be removed after discard');
    } finally { await close(); }
  });

  test('restore returns home to checkpoint contents', async () => {
    const { app, base, dir, close } = await spawnApp();
    try {
      await fetchJson(base, '/api/reset', { method: 'POST' });
      const res = await fetchJson(base, '/api/rehearse', { method: 'POST', body: { task: 'letter' } });
      assert.strictEqual(res.status, 200);
      const checkpointId = res.body.rehearsal.checkpointId;
      // Tamper with home directly (there is no write API).
      fs.writeFileSync(path.join(homeDir(dir), 'tamper.txt'), 'should not survive');
      fs.writeFileSync(path.join(homeDir(dir), 'notes', 'year-end.md'), 'tampered notes');
      const restore = await fetchJson(base, `/api/checkpoints/${checkpointId}/restore`, { method: 'POST' });
      assert.strictEqual(restore.status, 200);
      const after = await fetchJson(base, '/api/state');
      const rels = (function collect(nodes, out = []) { for (const n of nodes) { if (n.type === 'file') out.push(n.path); if (n.children) collect(n.children, out); } return out; })(after.body.workspace.children || [], []);
      assert.ok(!rels.includes('tamper.txt'), 'tampered file must be gone');
      assert.ok(rels.includes('notes/year-end.md'), 'original note restored');
      assert.ok(rels.includes('archive/year-end-notes.md') || rels.includes('drafts/year-end-draft.md'));
    } finally { await close(); }
  });

  test('state persists across server restart', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ust-persist-'));
    try {
      const app1 = await spawnApp({ varDir: dir });
      await fetchJson(app1.base, '/api/reset', { method: 'POST' });
      const res = await fetchJson(app1.base, '/api/rehearse', { method: 'POST', body: { task: 'budget' } });
      assert.strictEqual(res.status, 200);
      const checkpointId = res.body.rehearsal.checkpointId;
      await app1.close();

      const app2 = await spawnApp({ varDir: dir });
      try {
        const state = await fetchJson(app2.base, '/api/state');
        const checkpoint = state.body.checkpoints.find((c) => c.id === checkpointId);
        assert.ok(checkpoint, 'checkpoint must survive restart');
        const rehearsal = state.body.rehearsals.find((r) => r.checkpointId === checkpointId);
        assert.ok(rehearsal, 'rehearsal must survive restart');
      } finally { await app2.close(); }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('sleep then request wakes and records events', async () => {
    const { app, base, dir, close } = await spawnApp();
    try {
      await fetchJson(base, '/api/reset', { method: 'POST' });
      const sleep = await fetchJson(base, '/api/sleep', { method: 'POST' });
      assert.strictEqual(sleep.status, 200);
      assert.strictEqual(sleep.body.status, 'asleep');
      // Reading state is itself an interaction that wakes the sprite; instead
      // confirm the sleep was recorded in the event log before the wake.
      const stateBefore = await fetchJson(base, '/api/state');
      const typesBefore = stateBefore.body.events.map((e) => e.type);
      assert.ok(typesBefore.includes('sprite.sleep'), 'sleep must be recorded');
      // The next request wakes the sprite.
      const file = await fetchJson(base, '/api/file', { params: { path: 'notes/year-end.md' } });
      assert.strictEqual(file.status, 200);
      const state = await fetchJson(base, '/api/state');
      assert.strictEqual(state.body.sprite.status, 'awake');
      assert.ok(state.body.wakeEvents.length > 0, 'wake events must be recorded');
      const types = state.body.events.map((e) => e.type);
      assert.ok(types.includes('sprite.sleep'));
      assert.ok(types.includes('sprite.wake'));
    } finally { await close(); }
  });

  test('path traversal rejected in file API', async () => {
    const { app, base, dir, close } = await spawnApp();
    try {
      await fetchJson(base, '/api/reset', { method: 'POST' });
      const trav = await fetchJson(base, '/api/file', { params: { path: '../../etc/passwd' } });
      assert.strictEqual(trav.status, 400);
      const abs = await fetchJson(base, '/api/file', { params: { path: '/etc/passwd' } });
      assert.strictEqual(abs.status, 400);
      const ok = await fetchJson(base, '/api/file', { params: { path: 'notes/year-end.md' } });
      assert.strictEqual(ok.status, 200);
    } finally { await close(); }
  });

  test('isolation report finds no credential in workspace/state/logs', async () => {
    const { app, base, dir, close } = await spawnApp();
    try {
      await fetchJson(base, '/api/reset', { method: 'POST' });
      await fetchJson(base, '/api/rehearse', { method: 'POST', body: { task: 'letter' } });
      const iso = await fetchJson(base, '/api/isolation');
      assert.strictEqual(iso.status, 200);
      assert.strictEqual(iso.body.credentialFound, false);
      assert.strictEqual(iso.body.keyLikeFound, false);
      const notFound = iso.body.results.every((r) => r.found === false);
      assert.ok(notFound, 'all isolation scan results must be not found');
      assert.ok(Array.isArray(iso.body.gatewayCalls));
    } finally { await close(); }
  });
});

describe('HTTP API — gateway read-only enforcement', () => {
  test('non-GET github calls are refused', async () => {
    const { Gateway } = await import('../lib/gateway.mjs');
    const g = new Gateway({ mode: 'mock' });
    const refused = await g.call('github', 'conn-1', 'repos/octocat/hello-world', 'POST');
    assert.strictEqual(refused.status, 403);
    assert.ok(/refused/.test(JSON.stringify(refused.body)));
    const log = g.getCallLog();
    assert.strictEqual(log[0].status, 403);
    assert.strictEqual(log[0].method, 'POST');
  });
});
