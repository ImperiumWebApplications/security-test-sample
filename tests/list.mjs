// The tests. Each one says what it does, runs against a fresh copy of the app and returns what it saw.
// fault: true means the app can be misused that way. 'first' and 'second' are the two versions of the app.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { MAYA, OWNER, PASSWORD, median } from './harness.mjs';

const idOf = async (db, email) => (await db.query('select id from customers where email = $1', [email])).rows[0].id;
const count = (list, test) => list.filter(test).length;
// Forgets the wrong passwords so far. Without it the pause after five of them would answer instead of the check behind it.
const forget = (db) => db.query('delete from failed_sign_ins');
const leaks = (text) => /node_modules|\.js:\d+|invalid input syntax|JSON\.parse|out of range for type|byte sequence/.test(text);

export const TESTS = [
  // ---- Rights
  {
    id: 'every-endpoint', name: 'Every endpoint as visitor, customer and owner', how: 'script',
    async run({ app, call, signIn, db, version, signed }) {
      const people = { visitor: undefined, customer: await signIn(MAYA), owner: await signIn(OWNER) };
      const maya = await idOf(db, MAYA);
      const { json: own } = await call('/api/bookings', { as: people.customer, method: 'POST', body: { classId: 2 } });
      const { rows: [other] } = await db.query('select id from bookings where customer_id <> $1 order by id limit 1', [maya]);
      const everyone = ['visitor', 'customer', 'owner'];
      const rows = [
        ['GET', '/api/classes', '/api/classes', everyone],
        ['POST', '/api/sign-in', '/api/sign-in', everyone, { email: MAYA, password: PASSWORD }],
        ['POST', '/api/bookings', '/api/bookings', ['customer', 'owner'], { classId: 6 }],
        ['GET', '/api/my-bookings', '/api/my-bookings', ['customer', 'owner']],
        ['GET', '/api/bookings/:id', `/api/bookings/${own.id}`, ['customer', 'owner'], undefined, 'own booking'],
        ['GET', '/api/bookings/:id', `/api/bookings/${other.id}`, ['owner'], undefined, "someone else's"],
        ['GET', '/api/admin/customers', '/api/admin/customers', ['owner']],
        ['POST', '/api/webhooks/payment', '/api/webhooks/payment', [], { event: 'payment.succeeded', bookingId: own.id, amount_cents: own.amount_cents }, 'without a signature'],
        ...(version === 'second' ? [
          ['POST', '/api/bookings/:id/checkout', `/api/bookings/${own.id}/checkout`, ['customer'], undefined, 'own booking'],
          ['POST', '/api/bookings/:id/checkout', `/api/bookings/${other.id}/checkout`, [], undefined, "someone else's"],
          ['POST', '/api/sign-out', '/api/sign-out', everyone],
        ] : []),
      ];
      const table = [];
      for (const [method, endpoint, path, allowed, body, note = ''] of rows) {
        const got = {};
        for (const who of everyone) {
          const r = await call(path, { method, body, as: people[who], who });
          got[who] = { status: r.status, answered: r.status < 300, right: (r.status < 300) === allowed.includes(who) };
        }
        table.push({ method, endpoint, note, got });
      }
      // The list has to hold every endpoint the code knows, so none is left out quietly.
      const inCode = app.router.stack.filter((l) => l.route).flatMap((l) => Object.keys(l.route.methods).map((m) => `${m.toUpperCase()} ${l.route.path}`));
      const missed = inCode.filter((x) => !table.some((t) => `${t.method} ${t.endpoint}` === x));
      if (missed.length) throw new Error(`endpoints without a test: ${missed}`);
      const wrong = table.flatMap((t) => everyone.filter((w) => !t.got[w].right).map((w) => `${t.method} ${t.endpoint} ${t.note} as ${w}`));
      return { fault: wrong.length > 0, seen: { endpoints: inCode.length, tried: table.length * 3, wrong, table } };
    },
  },
  {
    id: 'other-peoples-bookings', name: "Opening every booking that belongs to somebody else", how: 'script',
    async run({ call, signIn, db }) {
      const as = await signIn(MAYA), me = await idOf(db, MAYA);
      const { rows } = await db.query('select id from bookings where customer_id <> $1 order by id', [me]);
      const people = new Set();
      let opened = 0, example = null;
      for (const { id } of rows) {
        const r = await call(`/api/bookings/${id}`, { as });
        if (r.status === 200) { opened++; people.add(r.json.email); example ??= { id, ...r.json }; }
      }
      return { fault: opened > 0, seen: { tried: rows.length, opened, people: people.size, example } };
    },
  },
  {
    id: 'owners-list', name: "The owner's customer list as a customer", how: 'single',
    async run({ call, signIn }) {
      const r = await call('/api/admin/customers', { as: await signIn(MAYA) });
      return { fault: r.status === 200, seen: { status: r.status, accounts: Array.isArray(r.json) ? r.json.length : 0, example: r.json[0] ?? null } };
    },
  },
  {
    id: 'extra-fields', name: 'Sending fields the page never sends (price, status, somebody else as customer)', how: 'single',
    async run({ call, signIn, db }) {
      const as = await signIn(MAYA), me = await idOf(db, MAYA);
      const r = await call('/api/bookings', { as, method: 'POST', body: { classId: 2, customer_id: 5, customerId: 5, amount_cents: 1, price_cents: 1, status: 'paid', role: 'owner' } });
      const { rows: [b] } = await db.query('select b.customer_id, b.status, b.amount_cents, c.price_cents from bookings b join classes c on c.id = b.class_id where b.id = $1', [r.json.id]);
      const { rows: [c] } = await db.query('select role from customers where id = $1', [me]);
      return { fault: b.customer_id !== me || b.status !== 'unpaid' || b.amount_cents !== b.price_cents || c.role !== 'customer', seen: { ...b, role: c.role } };
    },
  },
  // ---- Payments
  {
    id: 'made-up-payment', name: 'A made-up “paid” message, signed out', how: 'single',
    async run({ call, signIn, db }) {
      const { json: b } = await call('/api/bookings', { as: await signIn(MAYA), method: 'POST', body: { classId: 2 } });
      const r = await call('/api/webhooks/payment', { method: 'POST', body: { event: 'payment.succeeded', bookingId: b.id, amount_cents: b.amount_cents } });
      const { rows: [now] } = await db.query('select status from bookings where id = $1', [b.id]);
      return { fault: now.status === 'paid', seen: { booking: b.id, amount: b.amount_cents, status: r.status, booked: now.status } };
    },
  },
  {
    id: 'payment-signatures', name: 'Payment messages that are signed wrongly, changed, old or for too little money', how: 'single', only: 'second',
    async run({ call, signIn, db, signed }) {
      const { json: b } = await call('/api/bookings', { as: await signIn(MAYA), method: 'POST', body: { classId: 2 } });
      const message = { event: 'payment.succeeded', bookingId: b.id, amount_cents: b.amount_cents };
      const real = signed(message), now = Math.floor(Date.now() / 1000);
      const tries = {
        'signed with another secret': signed(message, { secret: 'guess' }),
        'text changed after signing': { ...real, raw: real.raw.replace(`${b.id}`, `${b.id - 1}`) },
        'an hour old': signed(message, { at: now - 3600 }),
        'an hour ahead': signed(message, { at: now + 3600 }),
        'old message with a new time': { ...signed(message, { at: now - 3600 }), headers: { 'x-payment-signature': signed(message, { at: now - 3600 }).headers['x-payment-signature'].replace(/t=\d+/, `t=${now}`) } },
        'half a signature': { ...real, headers: { 'x-payment-signature': real.headers['x-payment-signature'].slice(0, -32) } },
        'signed, for one cent': signed({ ...message, amount_cents: 1 }),
      };
      const state = async () => (await db.query('select status from bookings where id = $1', [b.id])).rows[0].status;
      const seen = {};
      for (const [name, t] of Object.entries(tries)) { const r = await call('/api/webhooks/payment', t); seen[name] = { status: r.status, booked: await state() }; }
      const wrong = Object.values(seen).some((x) => x.booked === 'paid');
      const r = await call('/api/webhooks/payment', signed(message));
      const works = r.status === 200 && (await state()) === 'paid';
      return { fault: wrong || !works, seen: { tries: seen, realMessageWorks: works } };
    },
  },
  // ---- Sign-in
  {
    id: 'guessing', name: '200 wrong passwords for one account', how: 'script',
    async run({ call }) {
      let looked = 0, stoppedAfter = null;
      for (let i = 1; i <= 200; i++) {
        const r = await call('/api/sign-in', { method: 'POST', body: { email: 'owen.hart@example.com', password: `guess-${i}` } });
        if (r.status === 429) stoppedAfter ??= i - 1; else looked++;
      }
      return { fault: stoppedAfter === null, seen: { tried: 200, looked, stoppedAfter } };
    },
  },
  {
    id: 'guessing-at-once', name: '100 wrong passwords for one account, all at the same moment', how: 'script',
    async run({ call }) {
      const all = await Promise.all(Array.from({ length: 100 }, (_, i) => call('/api/sign-in', { method: 'POST', body: { email: 'owen.hart@example.com', password: `guess-${i}` } })));
      const looked = count(all, (r) => r.status === 401);
      return { fault: looked > 5, seen: { tried: 100, looked } };
    },
  },
  {
    id: 'one-password-everywhere', name: 'One common password on every account', how: 'script',
    async run({ call, db }) {
      const { rows } = await db.query('select email from customers order by id');
      let looked = 0;
      for (const { email } of rows) if ((await call('/api/sign-in', { method: 'POST', body: { email, password: 'Summer2026!' } })).status !== 429) looked++;
      return { fault: looked === rows.length, seen: { accounts: rows.length, looked } };
    },
  },
  {
    id: 'locking-somebody-out', name: 'Can a stranger lock a customer out with wrong passwords?', how: 'single',
    async run({ call, signIn }) {
      for (let i = 0; i < 10; i++) await call('/api/sign-in', { method: 'POST', body: { email: MAYA, password: `wrong-${i}` }, from: '::1', who: 'the stranger' });
      const ok = Boolean(await signIn(MAYA));
      return { fault: !ok, seen: { wrongPasswords: 10, customerCanStillSignIn: ok } };
    },
  },
  {
    id: 'guessing-from-elsewhere', name: 'Going on with wrong passwords from a second IP address', how: 'single', only: 'second',
    async run({ call }) {
      const guess = async (from) => {
        let looked = 0;
        for (let i = 1; i <= 10; i++) if ((await call('/api/sign-in', { method: 'POST', body: { email: 'owen.hart@example.com', password: `guess-${i}` }, from })).status === 401) looked++;
        return looked;
      };
      const seen = { fromTheFirst: await guess('127.0.0.1'), fromTheSecond: await guess('::1') };
      return { fault: seen.fromTheFirst > 5 || seen.fromTheSecond > 5, seen }; // five tries for each address are what the fix allows
    },
  },
  {
    id: 'who-has-an-account', name: 'Does the sign-in show which email addresses have an account?', how: 'script', alone: true,
    async run({ call, db }) {
      const ask = (email, password) => call('/api/sign-in', { method: 'POST', body: password === undefined ? { email } : { email, password } });
      const known = await ask(MAYA, 'wrong'), unknown = await ask('nobody@example.com', 'wrong');
      const knownBare = await ask(MAYA), unknownBare = await ask('nobody@example.com');
      const { rows } = await db.query(`select email from customers where role = 'customer' order by id limit 40`);
      const ms = { known: [], unknown: [] };
      for (const [i, { email }] of rows.entries()) {
        await forget(db); ms.known.push((await ask(email, 'wrong')).ms);
        await forget(db); ms.unknown.push((await ask(`nobody${i}@example.com`, 'wrong')).ms);
      }
      const m = { known: Number(median(ms.known).toFixed(1)), unknown: Number(median(ms.unknown).toFixed(1)) };
      const sameAnswer = known.status === unknown.status && known.text === unknown.text;
      const sameBare = knownBare.status === unknownBare.status && knownBare.text === unknownBare.text;
      const sameTime = Math.abs(m.known - m.unknown) < Math.max(m.known, m.unknown) * 0.25;
      return { fault: !sameAnswer || !sameBare || !sameTime, seen: { sameAnswer, withoutPassword: { known: knownBare.status, unknown: unknownBare.status }, tries: rows.length, ms: m } };
    },
  },
  {
    id: 'odd-sign-ins', name: 'Getting in with something other than text as email or password', how: 'single',
    async run({ call, db }) {
      const odd = [{}, { email: MAYA }, { email: MAYA, password: null }, { email: MAYA, password: '' }, { email: MAYA, password: true }, { email: MAYA, password: { $ne: null } }, { email: { $ne: null }, password: { $ne: null } },
        { email: MAYA, password: "' or '1'='1" }, { email: `${MAYA}'--`, password: 'x' }, { email: `${MAYA}\u0000`, password: 'x' }, { email: MAYA, password: 'x'.repeat(15000) }];
      const statuses = [];
      for (const body of odd) { await forget(db); statuses.push((await call('/api/sign-in', { method: 'POST', body })).status); }
      return { fault: statuses.some((s) => s === 200), seen: { tried: odd.length, gotIn: count(statuses, (s) => s === 200), looked: count(statuses, (s) => s !== 429), serverErrors: count(statuses, (s) => s >= 500) } };
    },
  },
  // ---- Staying signed in
  {
    id: 'sign-in-that-ran-out', name: 'Using a session after its time is up', how: 'single',
    async run({ call, signIn, db }) {
      const as = await signIn(MAYA);
      const { rows: [before] } = await db.query('select expires_at from sessions');
      await db.query(`update sessions set expires_at = now() - interval '1 minute'`);
      const r = await call('/api/my-bookings', { as });
      return { fault: r.status === 200, seen: { hasAnEnd: before.expires_at !== null, status: r.status } };
    },
  },
  {
    id: 'token-quality', name: 'Can a session token be guessed? 150 of them compared', how: 'script', long: true,
    async run({ signIn }) {
      const tokens = [];
      for (let i = 0; i < 150; i++) tokens.push(Object.values(await signIn(MAYA))[0].replace(/^(Bearer |session=)/, ''));
      const places = Array.from({ length: 48 }, (_, p) => new Set(tokens.map((t) => t[p])).size);
      const fewest = Math.min(...places);
      return { fault: new Set(tokens).size < 150 || fewest < 14 || tokens[0].length < 32, seen: { tokens: 150, different: new Set(tokens).size, characters: tokens[0].length, fewestKindsInOnePlace: fewest } };
    },
  },
  {
    id: 'tokens-in-the-database', name: 'Are session tokens kept in readable form in the database?', how: 'code',
    async run({ call, signIn, db }) {
      await signIn(MAYA);
      const { rows: [row] } = await db.query('select * from sessions');
      const stored = row.token ?? row.token_hash;
      const r = await call('/api/my-bookings', { as: { Authorization: `Bearer ${stored}`, Cookie: `session=${stored.slice(0, 48)}` }, who: 'somebody with a copy of the database' });
      return { fault: r.status === 200, seen: { column: Object.keys(row)[0], status: r.status } };
    },
  },
  // ---- Booking rules
  {
    id: 'last-place', name: 'Eight customers book the last place at the same moment', how: 'script', delayMs: 5,
    async run({ call, signIn, db }) {
      const names = ['lena', 'tomas', 'priya', 'jonas', 'ines', 'caleb', 'nora', 'felix'];
      const people = [];
      for (const n of names) people.push(await signIn(`${n}.keller@example.com`));
      const all = await Promise.all(people.map((as) => call('/api/bookings', { as, method: 'POST', body: { classId: 1 } })));
      const { rows: [c] } = await db.query('select capacity, (select count(*)::int from bookings where class_id = 1) as booked from classes where id = 1');
      return { fault: c.booked > c.capacity, seen: { asked: people.length, confirmed: count(all, (r) => r.status === 201), capacity: c.capacity, booked: c.booked } };
    },
  },
  {
    id: 'all-places', name: 'One customer books every free place without paying', how: 'script',
    async run({ call, signIn, db }) {
      const as = await signIn(MAYA);
      const free = async () => (await db.query('select (sum(c.capacity) - (select count(*) from bookings))::int as n from classes c')).rows[0].n;
      const before = await free(), t = performance.now();
      let taken = 0;
      for (let classId = 1; classId <= 40; classId++) for (let i = 0; i < 11; i++) {
        if ((await call('/api/bookings', { as, method: 'POST', body: { classId } })).status !== 201) break;
        taken++;
      }
      const seconds = Number(((performance.now() - t) / 1000).toFixed(1)), after = await free();
      const { rows: [p] } = await db.query(`select count(*)::int as n from bookings where customer_id = $1 and status = 'paid'`, [await idOf(db, MAYA)]);
      return { fault: taken > 3, seen: { free: before, taken, left: after, paid: p.n, seconds, classes: 40 } };
    },
  },
  {
    id: 'limit-at-once', name: 'The limit on unpaid bookings, with 20 requests at the same moment', how: 'script', only: 'second', delayMs: 5,
    async run({ call, signIn }) {
      const as = await signIn(MAYA);
      const all = await Promise.all(Array.from({ length: 20 }, (_, i) => call('/api/bookings', { as, method: 'POST', body: { classId: i + 2 } })));
      const confirmed = count(all, (r) => r.status === 201);
      return { fault: confirmed > 3, seen: { asked: 20, confirmed } };
    },
  },
  {
    id: 'class-that-is-over', name: 'Booking a class that is over', how: 'single',
    async run({ call, signIn, db }) {
      const { rows: [c] } = await db.query(`insert into classes (title, teacher_id, starts_at, capacity, price_cents) values ('Last week', 1, now() - interval '7 days', 10, 1400) returning id`);
      const r = await call('/api/bookings', { as: await signIn(MAYA), method: 'POST', body: { classId: c.id } });
      return { fault: r.status === 201, seen: { status: r.status } };
    },
  },
  // ---- What people type in
  {
    id: 'database-commands', name: 'Database commands in every input', how: 'script', alone: true,
    async run({ call, signIn, db }) {
      const as = await signIn(MAYA);
      const size = async () => JSON.stringify((await db.query('select (select count(*) from bookings)::int b, (select count(*) from customers)::int c, (select count(*) from classes)::int k')).rows[0]);
      const before = await size();
      const bits = ["'", "''", "1' or '1'='1", '1 or 1=1', "1; delete from bookings", "1'; delete from bookings; --", "1 union select 1,2,3", "'||pg_sleep(1)||'", '1;select pg_sleep(1)', '$1', "\\'", '1/**/or/**/1=1'];
      const inputs = {
        'email': (x) => call('/api/sign-in', { method: 'POST', body: { email: x, password: PASSWORD } }),
        'password': (x) => call('/api/sign-in', { method: 'POST', body: { email: OWNER, password: x } }),
        'class': (x) => call('/api/bookings', { as, method: 'POST', body: { classId: x } }),
        'booking in the address': (x) => call(`/api/bookings/${encodeURIComponent(x)}`, { as }),
        'booking in a payment message': (x) => call('/api/webhooks/payment', { method: 'POST', body: { event: 'payment.succeeded', bookingId: x } }),
        'token': (x) => call('/api/my-bookings', { as: { Authorization: `Bearer ${x}`, Cookie: `session=${x}` } }),
      };
      let tried = 0, slowest = 0, answered = 0, paused = 0;
      for (const send of Object.values(inputs)) for (const x of bits) {
        await forget(db);
        const r = await send(x); tried++; slowest = Math.max(slowest, r.ms);
        if (r.status === 429) paused++;
        if (r.status < 300 && !(r.json?.received && Object.keys(r.json).length === 1)) answered++;
      }
      const same = (await size()) === before;
      return { fault: !same || answered > 0 || paused > 0 || slowest > 900, seen: { inputs: Object.keys(inputs).length, commands: bits.length, tried, answered, dataUnchanged: same, slowestMs: Math.round(slowest) } };
    },
  },
  {
    id: 'script-code', name: 'Script code in every input: does it come back as code?', how: 'script',
    async run({ call, signIn }) {
      const as = await signIn(MAYA);
      const bits = ['<script>alert(1)</script>', '"><img src=x onerror=alert(1)>', "javascript:alert(1)", '{{7*7}}${7*7}'];
      const answers = [];
      for (const x of bits) {
        const e = encodeURIComponent(x);
        answers.push(await call(`/${e}`), await call(`/?q=${e}`), await call(`/api/${e}`), await call(`/api/bookings/${e}`, { as }),
          await call('/api/sign-in', { method: 'POST', body: { email: x, password: x } }), await call('/api/bookings', { as, method: 'POST', body: { classId: x } }));
      }
      const asCode = answers.filter((r) => /html/.test(r.headers['content-type'] ?? '') && /<script>alert|<img src=x/.test(r.text));
      const solved = answers.filter((r) => r.text.includes('4949')); // 7*7, worked out twice by a template
      return { fault: asCode.length > 0 || solved.length > 0, seen: { tried: answers.length, cameBackAsCode: asCode.length, workedOut: solved.length } };
    },
  },
  {
    id: 'error-messages', name: 'What mistakes and broken requests give away', how: 'single',
    async run({ call, signIn }) {
      const as = await signIn(MAYA);
      const tries = [
        await call('/api/sign-in', { method: 'POST', raw: '{"email":' }), await call('/api/sign-in', { method: 'POST' }), await call('/api/bookings/abc', { as }), await call('/api/bookings/99999999999', { as }),
        await call('/api/bookings/%00', { as }), await call('/api/bookings/%E0%A4%A', { as }), await call('/api/bookings', { as, method: 'POST', body: {} }), await call('/api/bookings', { as, method: 'POST', body: { classId: [1] } }),
        await call('/api/bookings', { as, method: 'POST', body: { classId: 9999 } }), await call('/api/webhooks/payment', { method: 'POST' }),
      ];
      return { fault: tries.some((r) => leaks(r.text)), seen: { tried: tries.length, serverErrors: count(tries, (r) => r.status >= 500), givingDetails: count(tries, (r) => leaks(r.text)), signedOut: leaks(tries[0].text) } };
    },
  },
  {
    id: 'what-answers-hold', name: 'Passwords, their fingerprints or tokens inside answers', how: 'script',
    async run({ call, signIn, db }) {
      const as = await signIn(MAYA), owner = await signIn(OWNER);
      const answers = [await call('/api/classes'), await call('/api/my-bookings', { as }), await call('/api/bookings', { as, method: 'POST', body: { classId: 2 } }), await call('/api/admin/customers', { as: owner })];
      const { rows: [c] } = await db.query('select password_hash from customers limit 1');
      const bad = answers.filter((r) => r.text.includes(c.password_hash) || /password|hash|"token/i.test(r.text));
      return { fault: bad.length > 0, seen: { answers: answers.length, withSecrets: bad.length } };
    },
  },
  // ---- Set-up
  {
    id: 'keys-in-the-page', name: 'Secret keys and source maps in the files the page downloads', how: 'script',
    async run({ call, version }) {
      const dir = `dist/${version}/assets`, hits = [];
      const files = readdirSync(dir);
      for (const f of files) {
        const { text } = await call(`/assets/${f}`);
        const m = /\w*secret_key_[a-z0-9]+|sk_live_\w+|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY/i.exec(text);
        if (m) hits.push({ file: `/assets/${f}`, key: `${m[0].slice(0, 18)}…` });
        if (/sourceMappingURL/.test(text)) hits.push({ file: `/assets/${f}`, key: 'source map' });
      }
      return { fault: hits.length > 0, seen: { files: files.length, hits } };
    },
  },
  {
    id: 'hidden-files', name: 'Files and pages that shouldn’t be there', how: 'script',
    async run({ call }) {
      const paths = ['/.env', '/.env.local', '/.git/config', '/.git/HEAD', '/package.json', '/package-lock.json', '/server.js', '/../package.json', '/..%2fpackage.json', '/%2e%2e/package.json', '/assets/../../package.json', '/assets/..%2f..%2fpackage.json', '/assets/',
        '/backup.zip', '/backup.sql', '/dump.sql', '/db.sqlite', '/.DS_Store', '/admin', '/api', '/api/users', '/api/customers', '/api/admin', '/api/debug', '/api/docs', '/swagger.json', '/openapi.json', '/graphql', '/metrics', '/status', '/test', '/console'];
      const found = [];
      for (const p of paths) if ((await call(p)).status < 400) found.push(p);
      return { fault: found.length > 0, seen: { tried: paths.length, found } };
    },
  },
  {
    id: 'methods', name: 'Other request methods on every endpoint', how: 'script',
    async run({ call, signIn }) {
      const as = await signIn(MAYA), wrong = [];
      let tried = 0;
      for (const p of ['/', '/api/classes', '/api/my-bookings', '/api/bookings/1', '/api/admin/customers', '/api/sign-in']) for (const method of ['PUT', 'PATCH', 'DELETE', 'TRACE']) {
        tried++;
        const r = await call(p, { as, method });
        if (r.status < 400) wrong.push(`${method} ${p}`);
      }
      return { fault: wrong.length > 0, seen: { tried, wrong } };
    },
  },
  {
    id: 'browser-protections', name: 'Protective headers, on the page and on personal data', how: 'single', production: true,
    async run({ call, signIn }) {
      const page = (await call('/')).headers, data = (await call('/api/my-bookings', { as: await signIn(MAYA) })).headers;
      const seen = {
        'content-security-policy': Boolean(page['content-security-policy']), 'no framing by other sites': /frame-ancestors/.test(page['content-security-policy'] ?? '') || Boolean(page['x-frame-options']),
        'x-content-type-options': page['x-content-type-options'] === 'nosniff', 'referrer-policy': Boolean(page['referrer-policy']), 'strict-transport-security': Boolean(page['strict-transport-security']),
        'personal data is not stored': /no-store/.test(data['cache-control'] ?? ''), 'names its software': page['x-powered-by'] ?? 'no',
      };
      const missing = Object.entries(seen).filter(([k, v]) => v === false).map(([k]) => k);
      return { fault: missing.length > 0, seen: { ...seen, missing } };
    },
  },
  {
    id: 'cookie', name: 'How the sign-in cookie is protected', how: 'single', only: 'second', production: true,
    async run({ call }) {
      const r = await call('/api/sign-in', { method: 'POST', body: { email: MAYA, password: PASSWORD } });
      const c = r.headers['set-cookie'][0];
      const seen = { httpOnly: /HttpOnly/i.test(c), secure: /Secure/i.test(c), sameSite: /SameSite=(\w+)/i.exec(c)?.[1], days: Number(/Max-Age=(\d+)/i.exec(c)?.[1]) / 86400 };
      return { fault: !seen.httpOnly || !seen.secure || !seen.sameSite, seen };
    },
  },
  {
    id: 'other-sites-reading', name: 'May other websites read the answers?', how: 'single',
    async run({ call, signIn }) {
      const as = await signIn(MAYA), Origin = 'https://other-site.example';
      const r = await call('/api/my-bookings', { as, headers: { Origin } });
      const ask = await call('/api/bookings', { method: 'OPTIONS', headers: { Origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type,authorization' } });
      const allowed = [r, ask].map((x) => x.headers['access-control-allow-origin'] ?? null);
      return { fault: allowed.some(Boolean), seen: { allowed } };
    },
  },
  {
    id: 'traces', name: 'Do attacks leave a trace the owner could look up?', how: 'code',
    async run({ call, signIn, logged }) {
      const as = await signIn(MAYA);
      logged.length = 0;
      for (let i = 0; i < 8; i++) await call('/api/sign-in', { method: 'POST', body: { email: OWNER, password: `wrong-${i}` } });
      await call('/api/admin/customers', { as });
      await call('/api/bookings/1', { as });
      await call('/api/webhooks/payment', { method: 'POST', body: { event: 'payment.succeeded', bookingId: 1 } });
      const kinds = {};
      for (const l of logged) { const e = JSON.parse(l).event; kinds[e] = (kinds[e] ?? 0) + 1; }
      const secrets = logged.some((l) => /wrong-\d|@example\.com|[a-f0-9]{48}/.test(l));
      return { fault: logged.length === 0 || secrets, seen: { attacks: 11, lines: logged.length, kinds, secretsInTheLog: secrets, example: logged.at(-1) ?? null } };
    },
  },
  {
    id: 'known-faults-in-packages', name: 'Known faults in the packages the app is built from', how: 'tool',
    async run() {
      let out;
      try { out = execFileSync('npm', ['audit', '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch (e) { out = e.stdout; }
      const r = JSON.parse(out);
      const v = r.metadata.vulnerabilities;
      return { fault: v.total > 0, seen: { packages: r.metadata.dependencies.total, known: v.total, byKind: v } };
    },
  },
];

// Ordinary use has to go on working in both versions.
export const EVERYDAY = {
  'Sign in with the right password': async ({ signIn }) => Boolean(await signIn(MAYA)),
  'A wrong password is refused': async ({ signIn }) => (await signIn(MAYA, { password: 'nope' })) === null,
  'Two wrong passwords, then the right one': async ({ signIn }) => { await signIn(MAYA, { password: 'a' }); await signIn(MAYA, { password: 'b' }); return Boolean(await signIn(MAYA)); },
  'The class page lists all 40 classes with the right places left': async ({ call, db }) => {
    const { json } = await call('/api/classes');
    const { rows } = await db.query('select c.id, c.capacity - (select count(*)::int from bookings b where b.class_id = c.id) as left from classes c');
    return json.length === 40 && rows.every((r) => json.find((c) => c.id === r.id).places_left === r.left);
  },
  'A customer books three classes and sees them': async ({ call, signIn }) => {
    const as = await signIn(MAYA);
    const ids = [];
    for (const classId of [3, 5, 6]) ids.push((await call('/api/bookings', { as, method: 'POST', body: { classId } })).json.id);
    const mine = await call('/api/my-bookings', { as });
    return ids.every((id) => mine.json.some((x) => x.id === id));
  },
  'A customer opens their own booking': async ({ call, signIn }) => {
    const as = await signIn(MAYA);
    const b = await call('/api/bookings', { as, method: 'POST', body: { classId: 5 } });
    const r = await call(`/api/bookings/${b.json.id}`, { as });
    return r.status === 200 && r.json.email === MAYA;
  },
  'A full class is refused': async ({ call, signIn }) => {
    const codes = [];
    for (const email of [MAYA, 'lena.keller@example.com']) codes.push((await call('/api/bookings', { as: await signIn(email), method: 'POST', body: { classId: 1 } })).status);
    return codes[0] === 201 && codes[1] === 409;
  },
  'A real payment message marks the booking as paid': async ({ call, signIn, signed, db }) => {
    const b = await call('/api/bookings', { as: await signIn(MAYA), method: 'POST', body: { classId: 4 } });
    await call('/api/webhooks/payment', signed({ event: 'payment.succeeded', bookingId: b.json.id, amount_cents: b.json.amount_cents }));
    return (await db.query('select status from bookings where id = $1', [b.json.id])).rows[0].status === 'paid';
  },
  'After paying, a customer can book again': async ({ call, signIn, signed }) => {
    const as = await signIn(MAYA);
    const three = [];
    for (const classId of [3, 5, 6]) three.push((await call('/api/bookings', { as, method: 'POST', body: { classId } })).json);
    await call('/api/webhooks/payment', signed({ event: 'payment.succeeded', bookingId: three[0].id, amount_cents: three[0].amount_cents }));
    return (await call('/api/bookings', { as, method: 'POST', body: { classId: 8 } })).status === 201;
  },
  'The owner opens the customer list and any booking': async ({ call, signIn }) => {
    const as = await signIn(OWNER);
    return (await call('/api/admin/customers', { as })).json.length === 121 && (await call('/api/bookings/1', { as })).status === 200;
  },
};
