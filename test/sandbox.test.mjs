import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnApp, fetchJson, homeDir } from './_setup.mjs';
import { runInSandbox, sandboxCapabilities } from '../lib/sandbox.mjs';

test('sandbox isolates filesystem, network, and capabilities', async () => {
  const caps = sandboxCapabilities();
  assert.equal(caps.available, true, 'Linux namespace sandbox should be available on Linux');
  const { dir, close } = await spawnApp();
  try {
    const forkDir = path.join(dir, 'probe-fork');
    fs.mkdirSync(forkDir, { recursive: true });
    const realDeskPath = homeDir(dir);
    fs.writeFileSync(
      path.join(forkDir, 'probe.test.mjs'),
      [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import fs from 'node:fs';",
        "import { execSync } from 'node:child_process';",
        "test('real desk path is invisible', () => { assert.equal(fs.existsSync(" + JSON.stringify(realDeskPath) + "), false); });",
        "test('sprite socket is invisible', () => { assert.equal(fs.existsSync('/.sprite/api.sock'), false); });",
        "test('network is disabled', async () => { await assert.rejects(() => fetch('http://1.1.1.1')); });",
        "test('system /usr is read-only', () => { assert.throws(() => fs.writeFileSync('/usr/evil', 'x')); });",
        "test('capabilities dropped (cannot mount)', () => { assert.throws(() => execSync('mount -t tmpfs tmpfs /tmp', { stdio: 'pipe' })); });",
      ].join('\n')
    );
    const res = await runInSandbox({ forkDir, args: ['node', '--test', '--test-reporter=spec', '/desk/probe.test.mjs'] });
    assert.equal(res.ok, true, 'isolation probe failed: ' + res.stdout + '\n' + res.stderr);
    assert.equal(res.isolation.networkDisabled, true);
    assert.equal(res.isolation.capabilitiesDropped, true);
    assert.equal(res.isolation.realDeskMounted, false);
  } finally {
    await close();
  }
});

test('broken code edit fails in sandbox, blocks promotion, and leaves real desk untouched; clean fix passes and promotes', async () => {
  const { base, dir, close } = await spawnApp();
  try {
    const before = fs.readFileSync(path.join(homeDir(dir), 'project/expenses.mjs'), 'utf8');

    const bad = await fetchJson(base, '/api/rehearse', { method: 'POST', body: { task: 'code-break', reference: false } });
    assert.equal(bad.status, 200);
    assert.equal(bad.body.rehearsal.status, 'failed');
    assert.equal(bad.body.rehearsal.sandboxRun.ok, false);

    const blocked = await fetchJson(base, '/api/rehearsals/' + bad.body.rehearsal.id + '/promote', { method: 'POST' });
    assert.equal(blocked.status, 409);

    assert.equal(fs.readFileSync(path.join(homeDir(dir), 'project/expenses.mjs'), 'utf8'), before);

    const disc = await fetchJson(base, '/api/rehearsals/' + bad.body.rehearsal.id + '/discard', { method: 'POST' });
    assert.equal(disc.status, 200);

    const good = await fetchJson(base, '/api/rehearse', { method: 'POST', body: { task: 'code-fix', reference: false } });
    assert.equal(good.status, 200);
    assert.equal(good.body.rehearsal.status, 'verified');
    assert.equal(good.body.rehearsal.sandboxRun.ok, true);

    const prom = await fetchJson(base, '/api/rehearsals/' + good.body.rehearsal.id + '/promote', { method: 'POST' });
    assert.equal(prom.status, 200);
    const after = fs.readFileSync(path.join(homeDir(dir), 'project/expenses.mjs'), 'utf8');
    assert.ok(after.includes('serviceFeePct'), 'promoted expenses.mjs should include serviceFeePct');
  } finally {
    await close();
  }
});
