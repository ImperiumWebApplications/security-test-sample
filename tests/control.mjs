// Can the tests that found nothing find anything? This builds each fault into a copy of the fixed app and runs the test on it.
// Usage: node tests/control.mjs      (the copies are deleted afterwards)
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fork } from 'node:child_process';
import { start } from './harness.mjs';
import { TESTS } from './list.mjs';

const FAULTS = [
  ['every-endpoint', 'owner page open to customers', ["'/api/admin/customers', signedIn, ownerOnly,", "'/api/admin/customers', signedIn,"]],
  ['extra-fields', 'price taken from the request', ['[req.customer.id, c.id, c.price_cents]', '[req.customer.id, c.id, wholeNumber(req.body.amount_cents) ?? c.price_cents]']],
  ['payment-signatures', 'old messages accepted', ['const fresh = Math.abs(Date.now() / 1000 - Number(time)) <= MESSAGE_AGE_SECONDS;', 'const fresh = true;']],
  ['payment-signatures', 'amount not compared', ["where id = $1 and amount_cents = $2 returning id`, [id, paid]", "where id = $1 returning id`, [id]"]],
  ['locking-somebody-out', 'wrong passwords counted for the account alone', ['from failed_sign_ins where ip = $2 and at', "from failed_sign_ins where $2 <> '' and at"]],
  ['odd-sign-ins', 'an empty password counts as right', ["const ok = sameText(", "const ok = password === '' || sameText("]],
  ['token-quality', 'tokens counted upwards', ["const token = randomBytes(24).toString('hex');", "const token = String((globalThis.n = (globalThis.n ?? 0) + 1)).padStart(48, '0');"]],
  ['database-commands', 'booking number pasted into the database command', ["where b.id = $1 and (b.customer_id = $2 or $3 = 'owner')`, [id, req.customer.id, req.customer.role])\n      : { rows: [] };", "where b.id = ${req.params.id} or $1 = 0`, [1])\n      : await db.query(`select id from bookings where id = ${req.params.id}`);"]],
  ['script-code', 'the address repeated on the error page', ['  app.use((err, req, res, next) => {\n    const reference', "  app.use((req, res) => res.status(404).type('html').send(`No page called ${decodeURIComponent(req.url)}`));\n  app.use((err, req, res, next) => {\n    const reference"]],
  ['what-answers-hold', 'the whole customer row sent', ['select id, name, email, phone, role from customers order by name', 'select * from customers order by name']],
  ['hidden-files', 'the project folder served', ['app.use(express.static(webDir));', "app.use(express.static(webDir)); app.use(express.static('.'));"]],
  ['methods', 'every method accepted', ["app.get('/api/my-bookings'", "app.all('/api/my-bookings'"]],
  ['other-sites-reading', 'all websites allowed', ["'Referrer-Policy': 'same-origin',", "'Referrer-Policy': 'same-origin', 'Access-Control-Allow-Origin': '*',"]],
  ['cookie', 'scripts may read the cookie', ['httpOnly: true', 'httpOnly: false']],
  ['limit-at-once', 'unpaid bookings counted before the lock', ["const result = await db.transaction(async (tx) => {", "const { rows: [early] } = await db.query(`select count(*)::int as unpaid from bookings where customer_id = $1 and status = 'unpaid'`, [req.customer.id]);\n    const result = await db.transaction(async (tx) => {"], ['mine.unpaid >= UNPAID_AT_ONCE', 'early.unpaid >= UNPAID_AT_ONCE']],
  ['guessing-at-once', 'wrong passwords written down after the check', ["const { rows: [attempt] } = await db.query('insert into failed_sign_ins (email, ip) values ($1,$2) returning id', [email, req.ip]);", 'const attempt = { id: 0 };'], ["    if (!ok) {\n", "    if (!ok) {\n      await db.query('insert into failed_sign_ins (email, ip) values ($1,$2)', [email, req.ip]);\n"]],
];

async function run(i) {
  const [id, , ...edits] = FAULTS[i];
  let code = readFileSync('second/server.js', 'utf8');
  for (const [from, to] of edits) {
    if (code.split(from).length !== 2) throw new Error(`${id}: the place for the fault wasn't found once: ${from.slice(0, 60)}`);
    code = code.replace(from, () => to);
  }
  const folder = `control/${i}`;
  mkdirSync(folder, { recursive: true });
  writeFileSync(`${folder}/server.js`, code);
  const test = TESTS.find((t) => t.id === id);
  const app = await start('second', { ...test, folder });
  try { return await test.run(app); } finally { await app.stop(); }
}

if (process.send) {
  process.on('message', async (i) => { try { process.send({ i, result: await run(i) }); } catch (e) { process.send({ i, error: e.message }); } });
} else {
  const queue = FAULTS.map((_, i) => i), found = [];
  await Promise.all(Array.from({ length: 5 }, () => new Promise((done) => {
    const helper = fork(process.argv[1]);
    const next = () => { const i = queue.shift(); if (i === undefined) { helper.kill(); done(); } else helper.send(i); };
    helper.on('message', ({ i, result, error }) => { found[i] = error ? { error } : result; next(); });
    next();
  })));
  rmSync('control', { recursive: true, force: true });
  FAULTS.forEach(([id, fault], i) => console.log((found[i].error ? 'ERROR ' : found[i].fault ? 'found ' : 'MISSED').padEnd(7), id.padEnd(22), fault, found[i].error ?? ''));
  const all = found.every((f) => f.fault);
  writeFileSync('evidence/control.json', `${JSON.stringify({ ranAt: new Date().toISOString(), faults: FAULTS.map(([test, fault], i) => ({ test, fault, found: Boolean(found[i].fault) })) }, null, 2)}\n`);
  console.log(all ? `\nAll ${FAULTS.length} built-in faults were found.` : '\nSome were missed, see above.');
  process.exit(all ? 0 : 1);
}
