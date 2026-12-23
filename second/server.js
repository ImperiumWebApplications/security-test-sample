// The same app after the first security test, with its findings fixed.
import express from 'express';
import { createHash, createHmac, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const SESSION_DAYS = 7;
const WRONG_PER_ACCOUNT = 5; // wrong passwords for one account from one IP address, in 15 minutes
const WRONG_PER_IP = 20; // wrong passwords for all accounts together from one IP address, in 15 minutes
const UNPAID_AT_ONCE = 3;
const MESSAGE_AGE_SECONDS = 300;

const hash = promisify(scrypt); // runs beside the app, so a sign-in doesn't hold up everybody else
const fingerprint = (token) => createHash('sha256').update(token).digest('hex');
const sameText = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};
const wholeNumber = (v) => (/^\d{1,9}$/.test(String(v)) ? Number(v) : null);
const tokenIn = (req) => /(?:^|; )session=([a-f0-9]{48})/.exec(req.headers.cookie || '')?.[1];

export function createApp({ db, webDir, webhookSecret, log = console.error, production = process.env.NODE_ENV === 'production' }) {
  const app = express();
  app.disable('x-powered-by');
  // Behind a host's proxy, set app.set('trust proxy', 1), or every visitor seems to come from the same IP address.

  // One line for each event somebody may have to look up later. Never a password, a token or an email address.
  const note = (event, req, more = {}) => log(JSON.stringify({ at: new Date().toISOString(), event, ip: req.ip, ...more }));

  // Only our own files may run or load, and no other site may show this page inside theirs.
  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      ...(production ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}),
    });
    next();
  });
  app.use(express.json({ limit: '20kb', verify: (req, res, buf) => { req.rawBody = buf; } }));
  app.use(express.static(webDir));
  // Bookings and contact details don't belong in the memory of a shared computer.
  app.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

  const signedIn = async (req, res, next) => {
    const token = tokenIn(req);
    const { rows } = token
      ? await db.query('select c.id, c.name, c.role from sessions s join customers c on c.id = s.customer_id where s.token_hash = $1 and s.expires_at > now()', [fingerprint(token)])
      : { rows: [] };
    if (!rows[0]) return res.status(401).json({ error: 'Please sign in' });
    req.customer = rows[0];
    next();
  };
  const ownerOnly = (req, res, next) => {
    if (req.customer.role === 'owner') return next();
    note('owner page refused', req, { customer: req.customer.id });
    res.status(403).json({ error: 'Only the studio owner can open this' });
  };

  const cookie = { httpOnly: true, sameSite: 'lax', secure: production, path: '/' };

  app.post('/api/sign-in', async (req, res) => {
    const email = String(req.body?.email ?? '').replaceAll('\0', '').trim().toLowerCase().slice(0, 254);
    const password = String(req.body?.password ?? '').slice(0, 200);
    // Each try is written down before the password is looked at, so a hundred tries at once don't slip through together.
    // They count for the IP address they come from, so a stranger who types wrong passwords locks out nobody else.
    const { rows: [attempt] } = await db.query('insert into failed_sign_ins (email, ip) values ($1,$2) returning id', [email, req.ip]);
    const { rows: [tries] } = await db.query(`
      select count(*) filter (where email = $1)::int as here, count(*)::int as everywhere
      from failed_sign_ins where ip = $2 and at > now() - interval '15 minutes'`, [email, req.ip]);
    if (tries.here > WRONG_PER_ACCOUNT || tries.everywhere > WRONG_PER_IP) {
      await db.query('delete from failed_sign_ins where id = $1', [attempt.id]);
      note('sign-in paused', req);
      return res.status(429).json({ error: 'Too many wrong passwords. Try again in 15 minutes.' });
    }
    const { rows: [c] } = await db.query('select id, name, role, password_hash from customers where email = $1', [email]);
    // An unknown email address costs the same work as a known one, so the answer doesn't tell them apart.
    const [salt, stored] = c ? c.password_hash.split(':') : ['no-such-account', ''];
    const ok = sameText((await hash(password, salt, 32)).toString('hex'), stored);
    if (!ok) {
      note('wrong password', req, { customer: c?.id ?? null });
      return res.status(401).json({ error: 'Wrong email or password' });
    }
    await db.query('delete from failed_sign_ins where email = $1 and ip = $2', [email, req.ip]);
    const token = randomBytes(24).toString('hex');
    await db.query(`insert into sessions (token_hash, customer_id, expires_at) values ($1,$2, now() + $3 * interval '1 day')`, [fingerprint(token), c.id, SESSION_DAYS]);
    res.cookie('session', token, { ...cookie, maxAge: SESSION_DAYS * 864e5 });
    res.json({ name: c.name, role: c.role });
  });

  // Ends the sign-in on the server, not only in the browser.
  app.post('/api/sign-out', async (req, res) => {
    const token = tokenIn(req);
    if (token) {
      await db.query('delete from sessions where token_hash = $1', [fingerprint(token)]);
      res.clearCookie('session', cookie);
    }
    res.status(204).end();
  });

  app.get('/api/classes', async (req, res) => {
    const { rows } = await db.query(`
      select c.id, c.title, c.starts_at, c.capacity, c.price_cents, t.name as teacher,
             c.capacity - count(b.id)::int as places_left
      from classes c join teachers t on t.id = c.teacher_id left join bookings b on b.class_id = c.id
      where c.starts_at > now()
      group by c.id, t.name order by c.starts_at`);
    res.json(rows);
  });

  app.post('/api/bookings', signedIn, async (req, res) => {
    const classId = wholeNumber(req.body?.classId);
    if (!classId) return res.status(400).json({ error: 'Choose a class first' });
    const refuse = (status, error) => ({ status, body: { error } });
    const result = await db.transaction(async (tx) => {
      // Lock the customer, then the class: many requests at once are answered one after the other.
      await tx.query('select id from customers where id = $1 for update', [req.customer.id]);
      const { rows: [c] } = await tx.query('select id, capacity, price_cents, starts_at > now() as ahead from classes where id = $1 for update', [classId]);
      if (!c) return refuse(404, 'This class no longer exists');
      if (!c.ahead) return refuse(409, 'This class has already started');
      const { rows: [mine] } = await tx.query(`select count(*) filter (where class_id = $2)::int as here, count(*) filter (where status = 'unpaid')::int as unpaid from bookings where customer_id = $1`, [req.customer.id, classId]);
      if (mine.here) return refuse(409, 'You already have a place in this class');
      if (mine.unpaid >= UNPAID_AT_ONCE) return refuse(409, `You have ${UNPAID_AT_ONCE} bookings to pay for. Pay for one of them first.`);
      const { rows: [t] } = await tx.query('select count(*)::int as n from bookings where class_id = $1', [classId]);
      if (t.n >= c.capacity) return refuse(409, 'This class is full');
      const { rows: [b] } = await tx.query('insert into bookings (customer_id, class_id, amount_cents) values ($1,$2,$3) returning id, status, amount_cents', [req.customer.id, c.id, c.price_cents]);
      return { status: 201, body: b };
    });
    res.status(result.status).json(result.body);
  });

  app.get('/api/my-bookings', signedIn, async (req, res) => {
    const { rows } = await db.query('select b.id, b.status, b.amount_cents, c.title, c.starts_at from bookings b join classes c on c.id = b.class_id where b.customer_id = $1 order by c.starts_at', [req.customer.id]);
    res.json(rows);
  });

  app.get('/api/bookings/:id', signedIn, async (req, res) => {
    const id = wholeNumber(req.params.id);
    const { rows } = id
      ? await db.query(`select b.id, b.status, b.amount_cents, c.title, c.starts_at, u.name, u.email, u.phone from bookings b join classes c on c.id = b.class_id join customers u on u.id = b.customer_id where b.id = $1 and (b.customer_id = $2 or $3 = 'owner')`, [id, req.customer.id, req.customer.role])
      : { rows: [] };
    if (!rows[0]) {
      note('booking refused', req, { customer: req.customer.id, booking: id });
      return res.status(404).json({ error: 'Not found' });
    }
    res.json(rows[0]);
  });

  // The payment page is opened from here: the secret key and the price stay on the server.
  app.post('/api/bookings/:id/checkout', signedIn, async (req, res) => {
    const id = wholeNumber(req.params.id);
    const { rows } = id ? await db.query('select id, amount_cents from bookings where id = $1 and customer_id = $2', [id, req.customer.id]) : { rows: [] };
    if (!rows[0]) return res.status(404).json({ error: 'Not found' });
    res.json({ message: 'The payment page opens here in a live app.' });
  });

  app.get('/api/admin/customers', signedIn, ownerOnly, async (req, res) => {
    const { rows } = await db.query('select id, name, email, phone, role from customers order by name');
    res.json(rows);
  });

  // The provider signs the time and the exact text of each message. Anything unsigned, changed or old is refused.
  app.post('/api/webhooks/payment', async (req, res) => {
    const [, time, signature] = /^t=(\d{10}),v1=([a-f0-9]{64})$/.exec(req.headers['x-payment-signature'] ?? '') ?? [];
    const expected = createHmac('sha256', webhookSecret).update(`${time}.`).update(req.rawBody ?? '').digest('hex');
    const fresh = Math.abs(Date.now() / 1000 - Number(time)) <= MESSAGE_AGE_SECONDS;
    if (!time || !sameText(signature, expected) || !fresh) {
      note('payment message refused', req, { reason: !time ? 'no signature' : fresh ? 'wrong signature' : 'too old' });
      return res.status(401).json({ error: 'Not from the payment provider' });
    }
    const id = wholeNumber(req.body?.bookingId), paid = wholeNumber(req.body?.amount_cents);
    if (req.body?.event === 'payment.succeeded' && id) {
      const { rows } = await db.query(`update bookings set status = 'paid' where id = $1 and amount_cents = $2 returning id`, [id, paid]);
      if (!rows[0]) note('payment does not match', req, { booking: id });
    }
    res.json({ received: true });
  });

  app.use((err, req, res, next) => {
    const reference = randomUUID().slice(0, 8);
    note('error', req, { reference, message: err.message });
    res.status(err.status >= 400 && err.status < 500 ? err.status : 500).json({ error: `Something went wrong. Reference: ${reference}` });
  });
  return app;
}
