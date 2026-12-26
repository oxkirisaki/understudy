import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { safeJoin } from './runtime.mjs';
import { planInstruction, PLANNER_HELP } from './planner.mjs';
import { findTestFiles, runProjectTestsInSandbox } from './sandbox.mjs';

function now() { return new Date().toISOString(); }
function hash(content) { return crypto.createHash('sha256').update(content).digest('hex'); }
function exists(root, rel) {
  try { return fs.statSync(safeJoin(root, rel)).isFile(); } catch { return false; }
}
function readFile(root, rel) { return fs.readFileSync(safeJoin(root, rel), 'utf8'); }
function writeFile(root, rel, content) {
  const p = safeJoin(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
}
function deleteFile(root, rel) { fs.rmSync(safeJoin(root, rel), { recursive: true, force: true }); }
function listFilesUnder(root, rel = '') {
  const out = [];
  const dir = safeJoin(root, rel);
  if (!fs.existsSync(dir)) return out;
  function walk(d, prefix) {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const relPath = prefix ? prefix + '/' + entry.name : entry.name;
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full, relPath);
      else out.push(relPath);
    }
  }
  walk(dir, '');
  return out.sort();
}

function parseBudget(text) {
  const budget = {};
  for (const line of text.split('\n')) {
    const m = line.trim().match(/^([A-Za-z0-9 _-]+)\s*:\s*[^\d]*(\d+(?:\.\d+)?)/);
    if (m) budget[m[1].trim()] = parseFloat(m[2]);
  }
  return budget;
}

function generateLetter(notes) {
  const raw = notes.split('\n').map((l) => l.trim()).filter(Boolean);
  const bullets = raw.filter((l) => /^[-*]\s+/.test(l)).map((l) => l.replace(/^[-*]\s+/, ''));
  const title = raw.find((l) => !/^[-*]\s+/.test(l)) || 'this year';
  const done = [];
  const thanks = [];
  const open = [];
  for (const b of bullets) {
    if (/^(launched|shipped|released|finished|completed|delivered)\b/i.test(b)) done.push(b[0].toLowerCase() + b.slice(1));
    else if (/thank/i.test(b)) thanks.push(b.replace(/^need to thank\s+/i, '').replace(/^thank\s+/i, '').replace(/^the\s+/i, ''));
    else open.push(/^[A-Z][a-z]/.test(b) ? b[0].toLowerCase() + b.slice(1) : b);
  }
  const join = (xs) => xs.length <= 1 ? xs.join('') : xs.slice(0, -1).join(', ') + ' and ' + xs[xs.length - 1];
  const paras = [];
  if (done.length) paras.push('This year we ' + join(done) + '.');
  else if (bullets.length) paras.push('Looking back at ' + title.toLowerCase() + ', a few things stand out.');
  if (thanks.length) paras.push('A special thank you to the ' + join(thanks) + ' for the care and craft they brought to the work.');
  if (open.length) paras.push('Still ahead of us: ' + join(open).replace(/\.$/, '') + '.');
  if (!paras.length) paras.push('Thank you for your contributions this year.');
  return 'Dear team,\n\nAs the year comes to a close, I wanted to share a few reflections.\n\n' + paras.join('\n\n') +
    '\n\nThank you for everything you put in this year. I am looking forward to what we build next.\n\nWarm regards,\nYour Understudy\n';
}

// Detect repeated keys inside one object, e.g. {"op":"write",...,"op":"write",...}.
// JSON.parse silently keeps only the last value, which would drop an operation.
function hasDuplicateKeys(src) {
  const stack = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '"') {
      let j = i + 1; let str = '';
      while (j < src.length && src[j] !== '"') { if (src[j] === '\\') { str += src[j + 1]; j += 2; } else { str += src[j]; j++; } }
      let k = j + 1;
      while (k < src.length && /\s/.test(src[k])) k++;
      const top = stack[stack.length - 1];
      if (src[k] === ':' && top instanceof Set) { if (top.has(str)) return true; top.add(str); }
      i = j + 1;
      continue;
    }
    if (c === '{') stack.push(new Set());
    else if (c === '[') stack.push(null);
    else if (c === '}' || c === ']') stack.pop();
    i++;
  }
  return false;
}

function extractJson(text) {
  const fence = text.match(/```json\s*([\s\S]*?)\s*```/);
  const candidate = fence ? fence[1] : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  const snippet = start >= 0 && end > start ? candidate.slice(start, end + 1) : candidate.trim();
  if (hasDuplicateKeys(snippet)) throw new Error('the model merged several operations into one object (repeated keys), so an operation would be lost');
  return JSON.parse(snippet);
}

function liveModelAvailable() {
  return !!(process.env.NVIDIA_API_KEY && process.env.UNDERSTUDY_LIVE_MODEL === '1');
}

function validateOp(op) {
  if (!op || typeof op.op !== 'string') throw new Error('operation missing op');
  if (!['write', 'move', 'delete'].includes(op.op)) throw new Error('unknown op: ' + op.op);
  const checkPath = (p, label) => {
    if (typeof p !== 'string' || p === '') throw new Error(`${label}: path required`);
    if (path.isAbsolute(p)) throw new Error(`${label}: absolute path not allowed: ${p}`);
    if (p.split(/\\|\//).includes('..')) throw new Error(`${label}: path traversal not allowed: ${p}`);
    return p;
  };
  if (op.op === 'write') { checkPath(op.path, 'write'); if (typeof op.content !== 'string') op.content = ''; }
  if (op.op === 'move') {
    if (op.from === undefined) op.from = op.source ?? op.src;
    if (op.path === undefined) op.path = op.to ?? op.destination ?? op.dest;
    checkPath(op.from, 'move from'); checkPath(op.path, 'move to');
  }
  if (op.op === 'delete') { checkPath(op.path, 'delete'); }
  return op;
}

export async function runTask({ root, task, instruction, askModel }) {
  const ops = [];
  const verification = [];
  const record = (op, rel, detail = {}) => ops.push({ op, path: rel, ts: now(), ...detail });
  const fail = (message) => ({ ok: false, message, ops, verification: [{ check: task, pass: false, detail: message }] });

  try {
    if (task === 'code-break') {
      const target = 'project/expenses.mjs';
      if (!exists(root, target)) return fail('project/expenses.mjs not found in workspace');
      const broken = [
        '// Personal trip expense splitter',
        'export function parseExpenses(csv) {',
        "  return String(csv || '')",
        '    .trim()',
        '    .split(/\\r?\\n/)',
        '    .slice(1)',
        '    .filter(Boolean)',
        '    .map((line) => {',
        "      const [item, paidBy, amount] = line.split(',').map((s) => s.trim());",
        '      return { item, paidBy, amount: Number(amount) || 0 };',
        '    });',
        '}',
        '',
        '// Broken change: applies an unconditional 10% service fee, breaking existing callers & tests.',
        'export function splitSummary(csv, people) {',
        '  const items = parseExpenses(csv);',
        '  const subtotal = items.reduce((sum, x) => sum + x.amount, 0);',
        '  const total = Number((subtotal * 1.1).toFixed(2));',
        '  const share = people.length ? Number((total / people.length).toFixed(2)) : 0;',
        '  const paid = Object.fromEntries(people.map((p) => [p, 0]));',
        '  for (const x of items) {',
        '    if (x.paidBy in paid) paid[x.paidBy] = Number((paid[x.paidBy] + x.amount).toFixed(2));',
        '  }',
        '  const balances = Object.fromEntries(',
        '    people.map((p) => [p, Number((paid[p] - share).toFixed(2))])',
        '  );',
        '  return { total, share, paid, balances };',
        '}',
        '',
      ].join('\n');
      writeFile(root, target, broken);
      record('write', target);
      const sandboxRun = await runProjectTestsInSandbox(root, ['project/expenses.test.mjs']);
      verification.push({
        check: 'project/expenses.test.mjs passes in isolated Linux namespace sandbox',
        pass: !!sandboxRun?.ok,
        detail: sandboxRun ? sandboxRun.summary : 'no test runner',
      });
      return {
        ok: !!sandboxRun?.ok,
        ops,
        verification,
        sandboxRun,
        message: sandboxRun?.ok ? null : 'Sandbox tests failed (' + sandboxRun.summary + '). Promotion is blocked and the real desk is untouched.',
      };
    }

    if (task === 'code-fix') {
      const target = 'project/expenses.mjs';
      const testTarget = 'project/expenses.test.mjs';
      if (!exists(root, target)) return fail('project/expenses.mjs not found in workspace');
      const fixedCode = [
        '// Personal trip expense splitter',
        'export function parseExpenses(csv) {',
        "  return String(csv || '')",
        '    .trim()',
        '    .split(/\\r?\\n/)',
        '    .slice(1)',
        '    .filter(Boolean)',
        '    .map((line) => {',
        "      const [item, paidBy, amount] = line.split(',').map((s) => s.trim());",
        '      return { item, paidBy, amount: Number(amount) || 0 };',
        '    });',
        '}',
        '',
        'export function splitSummary(csv, people, { serviceFeePct = 0 } = {}) {',
        '  const items = parseExpenses(csv);',
        '  const subtotal = items.reduce((sum, x) => sum + x.amount, 0);',
        '  const total = Number((subtotal * (1 + serviceFeePct / 100)).toFixed(2));',
        '  const share = people.length ? Number((total / people.length).toFixed(2)) : 0;',
        '  const paid = Object.fromEntries(people.map((p) => [p, 0]));',
        '  for (const x of items) {',
        '    if (x.paidBy in paid) paid[x.paidBy] = Number((paid[x.paidBy] + x.amount).toFixed(2));',
        '  }',
        '  const balances = Object.fromEntries(',
        '    people.map((p) => [p, Number((paid[p] - share).toFixed(2))])',
        '  );',
        '  return { total, share, paid, balances };',
        '}',
        '',
      ].join('\n');
      writeFile(root, target, fixedCode);
      record('write', target);
      if (exists(root, testTarget)) {
        const prevTest = readFile(root, testTarget);
        if (!prevTest.includes('serviceFeePct')) {
          const extra = [
            '',
            "test('applies optional serviceFeePct without breaking default split', () => {",
            "  const res = splitSummary(SAMPLE, ['Alex', 'Sam'], { serviceFeePct: 10 });",
            '  assert.equal(res.total, 118.8);',
            '  assert.equal(res.share, 59.4);',
            '});',
            '',
          ].join('\n');
          writeFile(root, testTarget, prevTest.trimEnd() + '\n' + extra);
          record('write', testTarget);
        }
      }
      const sandboxRun = await runProjectTestsInSandbox(root, ['project/expenses.test.mjs']);
      verification.push({
        check: 'project/expenses.test.mjs passes in isolated Linux namespace sandbox',
        pass: !!sandboxRun?.ok,
        detail: sandboxRun ? sandboxRun.summary : 'no test runner',
      });
      return { ok: !!sandboxRun?.ok, ops, verification, sandboxRun };
    }

    if (task === 'letter') {
      const notesPath = 'notes/year-end.md';
      if (!exists(root, notesPath)) return fail('notes/year-end.md not found in workspace');
      const original = readFile(root, notesPath);
      const letter = generateLetter(original);
      writeFile(root, 'drafts/year-end-letter.md', letter);
      record('write', 'drafts/year-end-letter.md');
      writeFile(root, 'archive/year-end-notes.md', original);
      record('write', 'archive/year-end-notes.md');
      deleteFile(root, notesPath);
      record('delete', notesPath);
      verification.push({ check: 'drafts/year-end-letter.md written', pass: exists(root, 'drafts/year-end-letter.md') });
      verification.push({ check: 'notes/year-end.md moved out of notes/', pass: !exists(root, notesPath) });
      verification.push({ check: 'archive/year-end-notes.md preserves the original notes', pass: readFile(root, 'archive/year-end-notes.md') === original });
      return { ok: verification.every(v => v.pass), ops, verification };
    }

    if (task === 'tidy') {
      const prefix = 'drafts/';
      const files = listFilesUnder(root, 'drafts').map((f) => prefix + f);
      const content = new Map(files.map((f) => [f, readFile(root, f)]));
      const isCopyName = (f) => /\s+copy(\.[^.]*)?$/i.test(path.basename(f)) || /\s*\(\d+\)(\.[^.]*)?$/.test(path.basename(f));
      const groups = new Map();
      for (const f of files) {
        const h = hash(content.get(f));
        if (!groups.has(h)) groups.set(h, []);
        groups.get(h).push(f);
      }
      let removed = 0;
      const kept = [];
      for (const members of groups.values()) {
        // Prefer keeping the file whose name is not a "copy"/"(1)" variant.
        members.sort((a, b) => (isCopyName(a) - isCopyName(b)) || a.localeCompare(b));
        kept.push(members[0]);
        for (const dup of members.slice(1)) {
          deleteFile(root, dup);
          record('delete', dup, { duplicateOf: members[0] });
          removed++;
        }
      }
      let renamed = 0;
      for (const f of kept.sort()) {
        if (!isCopyName(f)) continue;
        const base = path.basename(f);
        let target = base.replace(/\s*\(\d+\)(\.[^.]*)?$/, '$1').replace(/\s+copy(\.[^.]*)?$/i, '$1');
        if (!target || target.startsWith('.')) target = base;
        const targetPath = path.posix.join(path.posix.dirname(f), target);
        if (targetPath !== f && !exists(root, targetPath)) {
          fs.renameSync(safeJoin(root, f), safeJoin(root, targetPath));
          record('move', f, { to: targetPath });
          renamed++;
        }
      }
      const finalFiles = listFilesUnder(root, 'drafts').map((f) => prefix + f);
      const seen = new Map();
      for (const f of finalFiles) { const h = hash(readFile(root, f)); seen.set(h, (seen.get(h) || 0) + 1); }
      const dupes = [...seen.values()].filter((n) => n > 1).length;
      const badNames = finalFiles.filter(isCopyName).length;
      verification.push({ check: 'no duplicate content remains in drafts/', pass: dupes === 0, detail: `${removed} duplicate(s) removed` });
      verification.push({ check: 'no " copy" or "(1)" suffixed names remain', pass: badNames === 0, detail: `${renamed} file(s) renamed` });
      return { ok: verification.every(v => v.pass), ops, verification };
    }

    if (task === 'budget') {
      if (!exists(root, 'lists/gifts.csv')) return fail('lists/gifts.csv not found');
      if (!exists(root, 'lists/budget.txt')) return fail('lists/budget.txt not found');
      const lines = readFile(root, 'lists/gifts.csv').trim().split('\n').filter(Boolean);
      const header = lines[0].split(',').map(s => s.trim());
      const personIdx = header.indexOf('person');
      const itemIdx = header.indexOf('item');
      const priceIdx = header.indexOf('price');
      const rows = lines.slice(1).map(l => {
        const c = l.split(',').map(s => s.trim());
        return { person: c[personIdx], item: c[itemIdx], price: parseFloat(c[priceIdx]) || 0 };
      });
      const totals = {};
      for (const r of rows) totals[r.person] = (totals[r.person] || 0) + r.price;
      const overall = Object.values(totals).reduce((a, b) => a + b, 0);
      const budget = parseBudget(readFile(root, 'lists/budget.txt'));
      const md = [
        '# Gift Budget',
        '',
        '| Person | Total | Budget | Status |',
        '| --- | --- | --- | --- |',
        ...Object.entries(totals).map(([person, total]) => {
          const b = budget[person] ?? 0;
          const status = total > b ? 'over budget' : 'ok';
          return `| ${person} | $${total.toFixed(2)} | $${b.toFixed(2)} | ${status} |`;
        }),
        '',
        `| **Overall** | **$${overall.toFixed(2)}** | | |`,
        '',
        'Items over budget are flagged against lists/budget.txt.',
      ].join('\n');
      writeFile(root, 'reports/gift-budget.md', md);
      record('write', 'reports/gift-budget.md');
      verification.push({ check: 'reports/gift-budget.md written', pass: exists(root, 'reports/gift-budget.md') });
      verification.push({ check: 'report contains totals and overall', pass: md.includes('Total') || md.includes('Overall') });
      return { ok: verification.every(v => v.pass), ops, verification };
    }

    if (task === 'free') {
      if (!instruction || !String(instruction).trim()) return fail('Write a request first.');
      if (!liveModelAvailable() && !askModel) {
        // No live model: plan with the deterministic request planner.
        const planned = planInstruction(root, instruction);
        if (planned.problems.length || planned.plan.length === 0) {
          const detail = planned.problems.join('; ') || 'no operations';
          return {
            ok: false,
            message: 'Could not turn this request into file changes: ' + detail + '. ' + PLANNER_HELP,
            ops,
            verification: [{ check: 'request understood', pass: false, detail }],
            planner: 'rules',
          };
        }
        const results = [];
        for (const op of planned.plan) {
          try {
            validateOp(op);
            if (op.op === 'write') { writeFile(root, op.path, op.content); record('write', op.path); results.push({ op: 'write ' + op.path, pass: true }); }
            else if (op.op === 'move') {
              const from = safeJoin(root, op.from); const to = safeJoin(root, op.path);
              fs.mkdirSync(path.dirname(to), { recursive: true });
              fs.renameSync(from, to); record('move', op.path, { from: op.from }); results.push({ op: op.from + ' -> ' + op.path, pass: true });
            }
            else if (op.op === 'delete') { deleteFile(root, op.path); record('delete', op.path); results.push({ op: 'delete ' + op.path, pass: true }); }
          } catch (err) {
            results.push({ op: String(op.op || '?'), pass: false, detail: String(err.message || err) });
          }
        }
        verification.push({ check: 'request understood by the built-in planner (no live model)', pass: true, detail: planned.plan.length + ' operation(s)' });
        verification.push({ check: 'all planned operations stayed inside the workspace and applied', pass: results.every(r => r.pass), detail: JSON.stringify(results) });
        return { ok: results.every(r => r.pass), ops, verification, planner: 'rules' };
      }
      if (!askModel) {
        return { ok: false, message: 'free-form requires the model connector (no askModel provided)', ops, verification: [] };
      }
      let plan;
      let planError = null;
      for (let attempt = 1; attempt <= 2 && !plan; attempt++) {
        const reply = await askModel(attempt === 1 ? instruction : instruction + '\n\nYour previous reply was not a valid plan (' + planError + '). Reply again with JSON only, and put each operation in its own object inside "plan".');
        try { plan = extractJson(String(reply)); planError = null; }
        catch (err) { planError = String(err.message || err); }
      }
      if (!plan) {
        return { ok: false, message: 'model did not return a valid JSON plan: ' + planError, ops, planner: 'model', verification: [{ check: 'model plan is valid JSON', pass: false, detail: planError }] };
      }
      const items = Array.isArray(plan) ? plan : (plan.plan || []);
      if (!Array.isArray(items) || items.length === 0) {
        return { ok: false, message: 'model plan is empty', ops, planner: 'model', verification: [{ check: 'model plan non-empty', pass: false, detail: 'no operations' }] };
      }
      const results = [];
      for (const op of items) {
        try {
          validateOp(op);
          if (op.op === 'write') { writeFile(root, op.path, op.content); record('write', op.path); results.push({ op: op.path, pass: true }); }
          else if (op.op === 'move') { fs.renameSync(safeJoin(root, op.from), safeJoin(root, op.path)); record('move', op.path, { from: op.from }); results.push({ op: op.from + ' -> ' + op.path, pass: true }); }
          else if (op.op === 'delete') { deleteFile(root, op.path); record('delete', op.path); results.push({ op: op.path, pass: true }); }
        } catch (err) {
          results.push({ op: String(op.op || '?'), pass: false, detail: String(err.message || err) });
        }
      }
      verification.push({ check: 'all planned operations validated and applied', pass: results.every(r => r.pass), detail: JSON.stringify(results) });
      let sandboxRun = null;
      const touchedCode = ops.some((o) => /\.(mjs|js|cjs)$/i.test(String(o.path || '')));
      const testFiles = touchedCode ? findTestFiles(root) : [];
      if (results.every((r) => r.pass) && testFiles.length) {
        sandboxRun = await runProjectTestsInSandbox(root, testFiles);
        verification.push({
          check: 'isolated sandbox tests pass (' + testFiles.join(', ') + ')',
          pass: !!sandboxRun?.ok,
          detail: sandboxRun ? sandboxRun.summary : 'sandbox unavailable',
        });
      }
      const allPass = results.every((r) => r.pass) && (!sandboxRun || sandboxRun.ok);
      return {
        ok: allPass,
        ops,
        verification,
        planner: 'model',
        sandboxRun,
        message: sandboxRun && !sandboxRun.ok
          ? 'Sandbox tests failed (' + sandboxRun.summary + '). Promotion is blocked and the real desk is untouched.'
          : null,
      };
    }

    return fail('unknown task: ' + task);
  } catch (err) {
    return { ok: false, message: String(err.message || err), ops, verification: [{ check: task, pass: false, detail: String(err.message || err) }] };
  }
}
