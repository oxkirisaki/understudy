import fs from 'node:fs';
import path from 'node:path';

export function isEmpty(dir) {
  try { return fs.readdirSync(dir).length === 0; } catch { return true; }
}

export function seedWorkspace(homeDir) {
  fs.mkdirSync(homeDir, { recursive: true });
  const files = {
    'project/expenses.mjs': `// Personal trip expense splitter
export function parseExpenses(csv) {
  return String(csv || '')
    .trim()
    .split(/\\r?\\n/)
    .slice(1)
    .filter(Boolean)
    .map((line) => {
      const [item, paidBy, amount] = line.split(',').map((s) => s.trim());
      return { item, paidBy, amount: Number(amount) || 0 };
    });
}

export function splitSummary(csv, people) {
  const items = parseExpenses(csv);
  const total = Number(items.reduce((sum, x) => sum + x.amount, 0).toFixed(2));
  const share = people.length ? Number((total / people.length).toFixed(2)) : 0;
  const paid = Object.fromEntries(people.map((p) => [p, 0]));
  for (const x of items) {
    if (x.paidBy in paid) paid[x.paidBy] = Number((paid[x.paidBy] + x.amount).toFixed(2));
  }
  const balances = Object.fromEntries(
    people.map((p) => [p, Number((paid[p] - share).toFixed(2))])
  );
  return { total, share, paid, balances };
}
`,
    'project/expenses.test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
import { parseExpenses, splitSummary } from './expenses.mjs';

const SAMPLE = [
  'item,paidBy,amount',
  'Dinner,Alex,48.00',
  'Groceries,Sam,36.00',
  'Gas,Alex,24.00',
].join('\\n');

test('parses expense rows from CSV', () => {
  const rows = parseExpenses(SAMPLE);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].item, 'Dinner');
  assert.equal(rows[1].amount, 36);
});

test('splits total evenly and computes net balances', () => {
  const res = splitSummary(SAMPLE, ['Alex', 'Sam']);
  assert.equal(res.total, 108);
  assert.equal(res.share, 54);
  assert.equal(res.balances.Alex, 18);
  assert.equal(res.balances.Sam, -18);
});

test('handles empty expense list cleanly', () => {
  const res = splitSummary('item,paidBy,amount\\n', ['Alex', 'Sam']);
  assert.equal(res.total, 0);
  assert.equal(res.share, 0);
  assert.deepEqual(res.balances, { Alex: 0, Sam: 0 });
});
`,
    'project/trip.csv': `item,paidBy,amount
Dinner,Alex,48.00
Groceries,Sam,36.00
Gas,Alex,24.00
`,
    'notes/year-end.md': `Year-end rough notes

- Launched the Sprites integration
- Shipped the understudy agent prototype
- Need to thank the design team
- Budget review pending
- Q1 goals: reliability, observability
`,
    'drafts/year-end-draft.md': `Draft letter

Hey team, this year was big. Thanks for everything. Let's keep going.
`,
    'drafts/year-end-draft copy.md': `Draft letter

Hey team, this year was big. Thanks for everything. Let's keep going.
`,
    'drafts/notes (1).md': `Old scratch notes
`,
    'lists/gifts.csv': `person,item,price
Alice,Book,12.50
Alice,Tea,8.00
Bob,Headphones,99.00
Bob,Notebook,6.00
Carol,Candle,14.00
Carol,Chocolate,5.00
Dave,Game,59.99
`,
    'lists/budget.txt': `Alice: 40
Bob: 80
Carol: 25
Dave: 50
`,
  };
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(homeDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  fs.mkdirSync(path.join(homeDir, 'reports'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, 'archive'), { recursive: true });
}
