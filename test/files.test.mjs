import { describe, test } from 'node:test';
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { spawnApp, fetchJson, homeDir } from './_setup.mjs';

const post = (base, p, body) => fetchJson(base, p, { method: 'POST', body });

describe('desk files — import, rename, delete', async () => {
  test('imports text files, takes a checkpoint, refuses unsafe paths', async () => {
    const { base, dir, close } = await spawnApp();
    try {
      await post(base, '/api/reset', {});
      const ok = await post(base, '/api/files/import', { files: [{ path: 'mine/todo.md', content: '- buy milk\n' }, { path: 'trip.txt', content: 'pack' }] });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      assert.equal(fs.readFileSync(path.join(homeDir(dir), 'mine/todo.md'), 'utf8'), '- buy milk\n');
      const st = await fetchJson(base, '/api/state');
      assert.ok(st.body.checkpoints.some((c) => /before import/.test(c.comment)));

      for (const bad of ['../escape.txt', '/abs.txt', '.hidden.txt', 'a.exe', 'dir//x.txt']) {
        const r = await post(base, '/api/files/import', { path: bad, content: 'x' });
        assert.equal(r.status, 400, bad + ' should be rejected');
      }
      const dup = await post(base, '/api/files/import', { path: 'trip.txt', content: 'other' });
      assert.equal(dup.status, 400);
      assert.equal(fs.readFileSync(path.join(homeDir(dir), 'trip.txt'), 'utf8'), 'pack');
      const over = await post(base, '/api/files/import', { path: 'trip.txt', content: 'other', overwrite: true });
      assert.equal(over.status, 200);
      const bin = await post(base, '/api/files/import', { path: 'b.txt', content: 'a\u0000b' });
      assert.equal(bin.status, 400);

      const ren = await post(base, '/api/files/rename', { from: 'trip.txt', to: 'archive/trip.txt' });
      assert.equal(ren.status, 200, JSON.stringify(ren.body));
      const clash = await post(base, '/api/files/rename', { from: 'archive/trip.txt', to: 'mine/todo.md' });
      assert.equal(clash.status, 409);
      const del = await post(base, '/api/files/delete', { path: 'archive/trip.txt' });
      assert.equal(del.status, 200);
      assert.ok(!fs.existsSync(path.join(homeDir(dir), 'archive/trip.txt')));

      // restore the checkpoint taken before the delete
      const st2 = await fetchJson(base, '/api/state');
      const cp = st2.body.checkpoints.find((c) => /before delete/.test(c.comment));
      const rs = await post(base, '/api/checkpoints/' + cp.id + '/restore', {});
      assert.equal(rs.status, 200);
      assert.ok(fs.existsSync(path.join(homeDir(dir), 'archive/trip.txt')));
    } finally { await close(); }
  });

  test('free-form requests on imported files rehearse, then promote or discard', async () => {
    const { base, dir, close } = await spawnApp();
    try {
      await post(base, '/api/reset', {});
      await post(base, '/api/files/import', { path: 'mine/todo.md', content: '- buy milk\n' });
      const r = await post(base, '/api/rehearse', { task: 'free', instruction: 'append "call mom" to todo.md then copy todo.md to backup/todo.md' });
      assert.equal(r.status, 200);
      const reh = r.body.rehearsal;
      assert.equal(reh.status, 'verified', reh.message);
      assert.equal(reh.planner, 'rules');
      assert.equal(fs.readFileSync(path.join(homeDir(dir), 'mine/todo.md'), 'utf8'), '- buy milk\n', 'desk unchanged during rehearsal');
      const pr = await post(base, '/api/rehearsals/' + reh.id + '/promote', {});
      assert.equal(pr.status, 200);
      assert.match(fs.readFileSync(path.join(homeDir(dir), 'mine/todo.md'), 'utf8'), /call mom/);
      assert.ok(fs.existsSync(path.join(homeDir(dir), 'backup/todo.md')));

      const d = await post(base, '/api/rehearse', { task: 'free', instruction: 'delete backup/todo.md' });
      assert.equal(d.body.rehearsal.status, 'verified', d.body.rehearsal.message);
      await post(base, '/api/rehearsals/' + d.body.rehearsal.id + '/discard', {});
      assert.ok(fs.existsSync(path.join(homeDir(dir), 'backup/todo.md')), 'discard keeps desk');

      const bad = await post(base, '/api/rehearse', { task: 'free', instruction: 'move todo.md to ../outside.md' });
      assert.equal(bad.body.rehearsal.status, 'failed');
    } finally { await close(); }
  });
});
