import fs from 'node:fs';
import path from 'node:path';
import { safeJoin } from './runtime.mjs';

// Deterministic planner for free-form requests when no live model connector is configured.
// It understands a small set of plain-English file operations and resolves file names
// against the files that exist on the understudy. It never guesses content it was not given.

function listFiles(root) {
  const out = [];
  const walk = (d, pre) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const rel = pre ? pre + '/' + e.name : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), rel);
      else if (e.isFile()) out.push(rel);
    }
  };
  if (fs.existsSync(root)) walk(root, '');
  return out.sort();
}

const unquote = (s) => String(s || '').trim().replace(/^["'`“‘]+|["'`”’]+$/g, '').trim();
const cleanPath = (s) => unquote(s).replace(/[.,;:]+$/, '').replace(/^\.\//, '');

function resolveExisting(root, ref) {
  const files = listFiles(root);
  const r = cleanPath(ref);
  if (!r) return { error: 'no file named' };
  if (files.includes(r)) return { path: r };
  const lower = r.toLowerCase();
  const ci = files.filter((f) => f.toLowerCase() === lower);
  if (ci.length === 1) return { path: ci[0] };
  const base = files.filter((f) => path.basename(f).toLowerCase() === lower);
  if (base.length === 1) return { path: base[0] };
  if (base.length > 1) return { error: '"' + r + '" matches several files: ' + base.join(', ') + '. Use the full path.' };
  const partial = files.filter((f) => f.toLowerCase().includes(lower));
  if (partial.length === 1) return { path: partial[0] };
  if (partial.length > 1) return { error: '"' + r + '" matches several files: ' + partial.join(', ') + '. Use the full path.' };
  return { error: 'no file named "' + r + '" on the desk' };
}

function resolveTarget(root, ref, sourcePath) {
  let t = cleanPath(ref);
  t = t.replace(/^(the\s+)?/i, '');
  if (/^(archive|the archive)$/i.test(t)) t = 'archive/';
  if (t.endsWith('/')) {
    const dir = t.replace(/\/+$/, '');
    return sourcePath ? dir + '/' + path.basename(sourcePath) : dir;
  }
  // A bare folder name that exists becomes that folder.
  try {
    if (!t.includes('/') && fs.statSync(safeJoin(root, t)).isDirectory()) return sourcePath ? t + '/' + path.basename(sourcePath) : t;
  } catch {}
  return t;
}

function checkTarget(root, t) {
  if (!t) return 'destination is empty';
  try { safeJoin(root, t); } catch (e) { return String(e.message || e); }
  if (t.endsWith('/')) return 'destination is a folder without a file name';
  return null;
}

function splitClauses(text) {
  return String(text || '')
    .split(/\n+|;|(?<=[^.\d])\.\s+(?=[A-Z])|\s+(?:and then|then|and)\s+(?=(?:please\s+)?(?:move|rename|delete|remove|archive|create|write|add|copy|duplicate|append|replace)\b)/i)
    .map((s) => s.trim().replace(/^(please|could you|can you|kindly)\s+/i, '').replace(/[.!]+$/, '').trim())
    .filter(Boolean);
}

export function planInstruction(root, instruction) {
  const clauses = splitClauses(instruction);
  const plan = [];
  const problems = [];
  if (!clauses.length) return { plan, problems: ['the request is empty'], clauses };

  for (const c of clauses) {
    let m;
    if ((m = c.match(/^(?:move|put)\s+(.+?)\s+(?:in)?to\s+(.+)$/i)) || (m = c.match(/^rename\s+(.+?)\s+(?:to|as)\s+(.+)$/i))) {
      const src = resolveExisting(root, m[1]);
      if (src.error) { problems.push(c + ': ' + src.error); continue; }
      const dst = resolveTarget(root, m[2], src.path);
      const bad = checkTarget(root, dst);
      if (bad) { problems.push(c + ': ' + bad); continue; }
      plan.push({ op: 'move', from: src.path, path: dst });
      continue;
    }
    if ((m = c.match(/^archive\s+(.+)$/i))) {
      const src = resolveExisting(root, m[1]);
      if (src.error) { problems.push(c + ': ' + src.error); continue; }
      plan.push({ op: 'move', from: src.path, path: 'archive/' + path.basename(src.path) });
      continue;
    }
    if ((m = c.match(/^(?:delete|remove)\s+(.+?)(?:\s+file)?$/i))) {
      const src = resolveExisting(root, m[1]);
      if (src.error) { problems.push(c + ': ' + src.error); continue; }
      plan.push({ op: 'delete', path: src.path });
      continue;
    }
    if ((m = c.match(/^(?:copy|duplicate)\s+(.+?)\s+(?:to|as)\s+(.+)$/i))) {
      const src = resolveExisting(root, m[1]);
      if (src.error) { problems.push(c + ': ' + src.error); continue; }
      const dst = resolveTarget(root, m[2], src.path);
      const bad = checkTarget(root, dst);
      if (bad) { problems.push(c + ': ' + bad); continue; }
      plan.push({ op: 'write', path: dst, content: fs.readFileSync(safeJoin(root, src.path), 'utf8') });
      continue;
    }
    if ((m = c.match(/^(?:create|write|add)\s+(?:a\s+)?(?:new\s+)?(?:file\s+)?(.+?)\s+(?:with(?:\s+the)?(?:\s+text|\s+content)?|saying|containing|that says|:)\s+([\s\S]+)$/i))) {
      const dst = resolveTarget(root, m[1], null);
      const bad = checkTarget(root, dst);
      if (bad) { problems.push(c + ': ' + bad); continue; }
      let content = m[2].trim();
      const q = content.match(/^["“]([\s\S]*)["”]$/);
      if (q) content = q[1];
      plan.push({ op: 'write', path: dst, content: content.replace(/\\n/g, '\n') + (content.endsWith('\n') ? '' : '\n') });
      continue;
    }
    if ((m = c.match(/^append\s+([\s\S]+?)\s+to\s+(.+)$/i))) {
      const src = resolveExisting(root, m[2]);
      if (src.error) { problems.push(c + ': ' + src.error); continue; }
      let add = unquote(m[1]);
      const prev = fs.readFileSync(safeJoin(root, src.path), 'utf8');
      plan.push({ op: 'write', path: src.path, content: prev + (prev.endsWith('\n') || prev === '' ? '' : '\n') + add + '\n' });
      continue;
    }
    if ((m = c.match(/^replace\s+["“]?(.+?)["”]?\s+with\s+["“]?(.+?)["”]?\s+in\s+(.+)$/i))) {
      const src = resolveExisting(root, m[3]);
      if (src.error) { problems.push(c + ': ' + src.error); continue; }
      const prev = fs.readFileSync(safeJoin(root, src.path), 'utf8');
      if (!prev.includes(m[1])) { problems.push(c + ': "' + m[1] + '" does not appear in ' + src.path); continue; }
      plan.push({ op: 'write', path: src.path, content: prev.split(m[1]).join(m[2]) });
      continue;
    }
    problems.push(c + ': not understood');
  }
  return { plan, problems, clauses };
}

export const PLANNER_HELP = 'Without a live model, requests can: move A to B (or into a folder), rename A to B, archive A, delete A, copy A to B, create F with "text", append "text" to A, replace "x" with "y" in A. Separate several steps with "then", "and" or new lines.';
