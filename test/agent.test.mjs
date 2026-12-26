import { describe, test, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runTask } from '../lib/agent.mjs';

function makeRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ust-agent-'));
  fs.mkdirSync(path.join(dir, 'notes'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'drafts'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'lists'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'reports'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'archive'), { recursive: true });
  return dir;
}

function cleanup(root) { fs.rmSync(root, { recursive: true, force: true }); }

describe('agent — letter', async () => {
  test('writes letter, moves notes to archive, all checks pass', async () => {
    const root = makeRoot();
    try {
      fs.writeFileSync(path.join(root, 'notes', 'year-end.md'), 'Launch Sprites integration\nThank design team\n');
      const result = await runTask({ root, task: 'letter' });
      assert.strictEqual(result.ok, true);
      assert.ok(result.ops.some((o) => o.op === 'write' && o.path === 'drafts/year-end-letter.md'));
      assert.ok(result.ops.some((o) => o.op === 'write' && o.path === 'archive/year-end-notes.md'));
      assert.ok(result.ops.some((o) => o.op === 'delete' && o.path === 'notes/year-end.md'));
      assert.ok(fs.existsSync(path.join(root, 'drafts', 'year-end-letter.md')));
      assert.ok(!fs.existsSync(path.join(root, 'notes', 'year-end.md')));
      assert.strictEqual(fs.readFileSync(path.join(root, 'archive', 'year-end-notes.md'), 'utf8'), 'Launch Sprites integration\nThank design team\n');
      assert.ok(result.verification.every((v) => v.pass));
    } finally { cleanup(root); }
  });
});

describe('agent — tidy', async () => {
  test('removes duplicates and renames copy / (1) files', async () => {
    const root = makeRoot();
    try {
      const content = 'duplicate content';
      fs.writeFileSync(path.join(root, 'drafts', 'a.md'), content);
      fs.writeFileSync(path.join(root, 'drafts', 'a copy.md'), content);
      fs.writeFileSync(path.join(root, 'drafts', 'b (1).md'), 'other');
      fs.writeFileSync(path.join(root, 'drafts', 'c copy.md'), 'other');
      const result = await runTask({ root, task: 'tidy' });
      assert.strictEqual(result.ok, true);
      const remaining = fs.readdirSync(path.join(root, 'drafts'));
      assert.ok(!remaining.some((f) => / copy\./i.test(f)));
      assert.ok(!remaining.some((f) => /\(\d\)/.test(f)));
      const aMd = fs.readFileSync(path.join(root, 'drafts', 'a.md'), 'utf8');
      assert.strictEqual(aMd, content);
      assert.ok(result.verification.every((v) => v.pass));
    } finally { cleanup(root); }
  });
});

describe('agent — budget', async () => {
  test('writes report with totals per person and overall', async () => {
    const root = makeRoot();
    try {
      fs.writeFileSync(path.join(root, 'lists', 'gifts.csv'), 'person,item,price\nAlice,Book,12.50\nAlice,Tea,8.00\nBob,Headphones,99.00\n');
      fs.writeFileSync(path.join(root, 'lists', 'budget.txt'), 'Alice: 40\nBob: 80\n');
      const result = await runTask({ root, task: 'budget' });
      assert.strictEqual(result.ok, true);
      const report = fs.readFileSync(path.join(root, 'reports', 'gift-budget.md'), 'utf8');
      assert.ok(report.includes('Alice'));
      assert.ok(report.includes('Bob'));
      assert.ok(report.includes('20.50') || report.includes('$20.50'));
      assert.ok(report.includes('Overall') || report.includes('Total'));
      assert.ok(result.verification.every((v) => v.pass));
    } finally { cleanup(root); }
  });
});

describe('agent — free without model', async () => {
  test('returns a clear message without calling a model', async () => {
    delete process.env.NVIDIA_API_KEY;
    delete process.env.UNDERSTUDY_LIVE_MODEL;
    const root = makeRoot();
    try {
      // Without a model, an instruction the built-in planner cannot read fails with guidance.
      const result = await runTask({ root, task: 'free', instruction: 'make everything nicer' });
      assert.strictEqual(result.ok, false);
      assert.ok(/not understood/.test(result.message));
      assert.ok(result.verification.some((v) => !v.pass));
      const ok = await runTask({ root, task: 'free', instruction: 'create hello.txt with "hi there"' });
      assert.strictEqual(ok.ok, true, ok.message);
      assert.strictEqual(ok.planner, 'rules');
    } finally { cleanup(root); }
  });
});

describe('agent — free with model plan validation', async () => {
  const oldKey = process.env.NVIDIA_API_KEY;
  const oldLive = process.env.UNDERSTUDY_LIVE_MODEL;

  afterEach(() => {
    if (oldKey === undefined) delete process.env.NVIDIA_API_KEY; else process.env.NVIDIA_API_KEY = oldKey;
    if (oldLive === undefined) delete process.env.UNDERSTUDY_LIVE_MODEL; else process.env.UNDERSTUDY_LIVE_MODEL = oldLive;
  });

  test('rejects a plan with path traversal', async () => {
    process.env.NVIDIA_API_KEY = 'test-key';
    process.env.UNDERSTUDY_LIVE_MODEL = '1';
    const root = makeRoot();
    try {
      const result = await runTask({
        root, task: 'free', instruction: 'write outside',
        askModel: async () => JSON.stringify({ plan: [{ op: 'write', path: '../evil.txt', content: 'x' }] }),
      });
      assert.strictEqual(result.ok, false);
      assert.ok(result.verification.some((v) => !v.pass));
      assert.ok(/traversal|outside workspace/.test(JSON.stringify(result.verification)));
    } finally { cleanup(root); }
  });

  test('applies a valid write/move/delete plan within the workspace', async () => {
    process.env.NVIDIA_API_KEY = 'test-key';
    process.env.UNDERSTUDY_LIVE_MODEL = '1';
    const root = makeRoot();
    try {
      fs.writeFileSync(path.join(root, 'notes', 'todo.md'), 'do it');
      const result = await runTask({
        root, task: 'free', instruction: 'reorganize',
        askModel: async () => JSON.stringify({
          plan: [
            { op: 'write', path: 'reports/x.md', content: 'new file' },
            { op: 'move', from: 'notes/todo.md', path: 'reports/todo.md' },
            { op: 'delete', path: 'reports/x.md' },
          ],
        }),
      });
      assert.strictEqual(result.ok, true);
      assert.ok(fs.existsSync(path.join(root, 'reports', 'todo.md')));
      assert.ok(!fs.existsSync(path.join(root, 'notes', 'todo.md')));
      assert.ok(!fs.existsSync(path.join(root, 'reports', 'x.md')));
    } finally { cleanup(root); }
  });
});
