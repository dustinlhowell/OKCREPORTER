// End to end: start a real server on a temp data folder, fill it, reset it, and check what was wiped and what was kept.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 18000 + Math.floor(Math.random() * 2000), U = `http://127.0.0.1:${PORT}`;
const DATA = mkdtempSync(join(tmpdir(), 'ledger-reset-'));
let srv, cookie = '', token = '';

async function call(method, path, body, { auth, keepCookie = true } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (auth) headers.authorization = auth; else if (cookie) headers.cookie = cookie;
  const r = await fetch(U + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const sc = r.headers.get('set-cookie');
  if (sc && keepCookie && !auth) cookie = sc.split(';')[0];
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data };
}
const db = () => new DatabaseSync(join(DATA, 'ledger.db'));
const count = (t) => { const d = db(); try { return d.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c; } finally { d.close(); } };

before(async () => {
  srv = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: DATA, NODE_ENV: 'test', TZ: 'America/Chicago' }, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) { try { if ((await fetch(`${U}/api/status`)).ok) return; } catch {} await new Promise((r) => setTimeout(r, 100)); }
  throw new Error('server did not start');
});
after(() => { srv?.kill(); rmSync(DATA, { recursive: true, force: true }); });

test('set up a household budget with data, bank records and backups', async () => {
  assert.equal((await call('POST', '/api/setup', { name: 'Dustin', email: 'd@example.com', password: 'password1', household: 'Howell household' })).status, 200);
  token = (await call('POST', '/api/tokens', { name: 'iPhone' })).data.token;
  assert.ok(token.startsWith('lgp_'));
  await call('PUT', '/api/settings', { low_pct: 80, large_charge: 75000 });
  const { items } = (await call('GET', '/api/layout')).data;
  const groceries = items.find((i) => i.name === 'Groceries').id;
  assert.equal((await call('POST', '/api/txns', { amount: 4250, payee: 'Costco', lines: [{ item_id: groceries, amount: 4250 }] })).status, 200);
  assert.equal((await call('POST', '/api/debts', { name: 'Visa', balance: '1200', min_payment: '35' })).status, 200);
  assert.equal((await call('POST', '/api/recurring', { name: 'Rent', amount: '1450', rule: { freq: 'monthly', start: '2026-12-01' } })).status, 200);
  // Bank data as a SimpleFIN sync would leave it.
  const d = db();
  d.exec(`INSERT INTO bank_links(access, label, start_date, created) VALUES ('v1:secret', 'SimpleFIN', '2026-08-01', 1);
    INSERT INTO bank_accounts(id, link_id, org, name, balance, account_id, created) VALUES ('ACT-1', 1, 'First Fidelity Bank', 'Checking', 371244, 1, 1);
    INSERT INTO txns(date, kind, amount, payee, bank_id, raw_payee, reviewed, created, updated) VALUES ('2026-12-01', 'expense', 1799, 'Netflix', 'ACT-1:t1', 'POS NETFLIX.COM', 0, 1, 1);
    INSERT INTO payee_names(key, name) VALUES ('bestbuy', 'Best Buy'); INSERT INTO bank_ignored(bank_id) VALUES ('ACT-1:t9');`);
  d.close();
  mkdirSync(join(DATA, 'backups'), { recursive: true });
  writeFileSync(join(DATA, 'backups', 'ledger-2026-12-28.db'), 'old snapshot with bank data');
  assert.equal(count('txns'), 2);
  assert.equal(count('bank_accounts'), 1);
});

test('every-2-weeks debt: calendar shows each payment 14 days apart and marks the one paid', async () => {
  const t = (await call('GET', '/api/me')).data.today;
  const next = new Date(Date.parse(t + 'T12:00:00Z') + 2 * 864e5).toISOString().slice(0, 10);
  assert.equal((await call('POST', '/api/debts', { name: 'Truck', balance: '9000', min_payment: '150', freq: 'biweekly' })).status, 400); // needs a next date
  const r = await call('POST', '/api/debts', { name: 'Truck', balance: '9000', min_payment: '150', freq: 'biweekly', next_due: next });
  assert.equal(r.status, 200);
  const to = new Date(Date.parse(next + 'T12:00:00Z') + 30 * 864e5).toISOString().slice(0, 10);
  let dues = (await call('GET', `/api/calendar?from=${t}&to=${to}`)).data.scheduled.filter((x) => x.type === 'debt' && x.name === 'Truck');
  assert.ok(dues.length >= 2);
  assert.equal(dues[0].date, next);
  assert.equal((Date.parse(dues[1].date) - Date.parse(dues[0].date)) / 864e5, 14);
  assert.equal(dues[0].amount, 15000);
  await call('POST', `/api/debts/${r.data.id}/pay`, { amount: '150', date: t });
  dues = (await call('GET', `/api/calendar?from=${t}&to=${to}`)).data.scheduled.filter((x) => x.type === 'debt' && x.name === 'Truck');
  assert.equal(dues[0].status, 'paid');
  assert.notEqual(dues[1].status, 'paid');
  const s = (await call('GET', '/api/debts')).data;
  const truck = s.debts.find((d) => d.name === 'Truck');
  assert.equal(truck.freq, 'biweekly'); assert.equal(truck.next_due, next); assert.equal(truck.due_day, null);
  // Switch it to monthly and back.
  assert.equal((await call('PATCH', `/api/debts/${truck.id}`, { freq: 'monthly', due_day: 20 })).status, 200);
  const m = (await call('GET', '/api/debts')).data.debts.find((d) => d.id === truck.id);
  assert.equal(m.freq, 'monthly'); assert.equal(m.due_day, 20); assert.equal(m.next_due, null);
});

test('reset is refused without RESET, with a wrong password, and keeps the session after a wrong password', async () => {
  const before = count('txns');
  assert.equal((await call('POST', '/api/reset', { mode: 'budget', password: 'password1', confirm: 'nope' })).status, 400);
  const wrong = await call('POST', '/api/reset', { mode: 'budget', password: 'bad-password', confirm: 'RESET' });
  assert.equal(wrong.status, 403);
  assert.equal((await call('GET', '/api/me')).status, 200);
  assert.equal(count('txns'), before);
});

test('"start a new budget" wipes budget and bank data but keeps logins and the phone token', async () => {
  const oldKey = readFileSync(join(DATA, 'secret.key'));
  const r = await call('POST', '/api/reset', { mode: 'budget', password: 'password1', confirm: 'reset', start_month: '2027-01', end_month: '2027-12' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.simplefin, true);
  assert.equal(r.data.backups.local, 1);
  for (const t of ['txns', 'lines', 'debts', 'recurring', 'bank_links', 'bank_accounts', 'bank_ignored', 'payee_names', 'payees', 'plans']) assert.equal(count(t), 0, t);
  assert.deepEqual(readdirSync(join(DATA, 'backups')).filter((f) => f.endsWith('.db')), []);
  assert.ok(!readFileSync(join(DATA, 'secret.key')).equals(oldKey), 'secret.key rotated');
  assert.ok(!readFileSync(join(DATA, 'ledger.db')).includes('NETFLIX'), 'bank text gone from the database file');
  // Kept: the session, the user, the phone token, and settings that aren't budget data.
  assert.equal((await call('GET', '/api/me')).status, 200);
  const cats = await call('GET', '/api/spend/categories', undefined, { auth: `Bearer ${token}` });
  assert.equal(cats.status, 200);
  assert.ok(cats.data.some((c) => c.includes('Groceries')), 'starter categories re-created');
  const s = (await call('GET', '/api/settings')).data;
  assert.equal(s.start_month, '2027-01'); assert.equal(s.end_month, '2027-12');
  assert.equal(s.household, 'Howell household'); assert.equal(s.low_pct, 80); assert.equal(s.large_charge, 75000);
  assert.equal(s.snowball_extra, 0);
  assert.equal((await call('GET', '/api/accounts')).data.length, 3);
  assert.equal((await call('GET', '/api/txns')).data.length, 0);
  // The new budget works.
  assert.equal((await call('POST', '/api/spend?format=text', { amount: 5, category: 'Coffee', payee: 'QT' }, { auth: token })).status, 200);
});

test('a blank new budget keeps only the income and debt groups', async () => {
  const r = await call('POST', '/api/reset', { mode: 'budget', password: 'password1', confirm: 'RESET', blank: true });
  assert.equal(r.status, 200);
  const groups = (await call('GET', '/api/layout')).data.groups.map((g) => g.name);
  assert.deepEqual(groups.sort(), ['Debt', 'Income']);
  assert.match(r.data.range.start, /^\d{4}-\d{2}$/);
  assert.equal(r.data.range.end, `${+r.data.range.start.slice(0, 4) + 1}-12`);
});

test('factory reset wipes everything and returns to first-time setup', async () => {
  const r = await call('POST', '/api/reset', { mode: 'factory', password: 'password1', confirm: 'RESET' });
  assert.equal(r.status, 200);
  for (const t of ['users', 'sessions', 'api_tokens', 'groups', 'items', 'accounts', 'kv']) assert.equal(count(t), 0, t);
  assert.equal((await call('GET', '/api/status')).data.setup, true);
  assert.equal((await call('GET', '/api/me', undefined, { keepCookie: false })).status, 401);
  assert.equal((await call('GET', '/api/spend/categories', undefined, { auth: `Bearer ${token}` })).status, 401);
  assert.equal((await call('POST', '/api/setup', { name: 'New', email: 'n@example.com', password: 'password2' })).status, 200);
});
