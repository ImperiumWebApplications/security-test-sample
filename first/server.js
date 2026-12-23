// The app as first built: it works on screen, with eight common faults planted in it.
import express from 'express';
import { randomBytes } from 'node:crypto';
import { hashPassword } from '../shared/db.js';

export function createApp({ db, webDir }) {
  const app = express();
  app.use(express.json());
  app.use(express.static(webDir));

  const signedIn = async (req, res, next) => {
    const token = (req.headers.authorization || '').replace('Bearer ', '');
    const { rows } = await db.query('select c.* from sessions s join customers c on c.id = s.customer_id where s.token = $1', [token]);
    if (!rows[0]) return res.status(401).json({ error: 'Please sign in' });
    req.customer = rows[0];
    next();
  };

  app.post('/api/sign-in', async (req, res) => {
    const { email, password } = req.body;
    const { rows } = await db.query('select * from customers where email = $1', [email]);
    const c = rows[0];
    if (!c || hashPassword(password, c.password_hash.split(':')[0]) !== c.password_hash) return res.status(401).json({ error: 'Wrong email or password' });
    const token = randomBytes(24).toString('hex');
    await db.query('insert into sessions (token, customer_id) values ($1,$2)', [token, c.id]);
    res.json({ token, name: c.name, role: c.role });
  });

  app.get('/api/classes', async (req, res) => {
    const { rows: classes } = await db.query('select * from classes order by starts_at');
    for (const c of classes) {
      const teacher = await db.query('select name from teachers where id = $1', [c.teacher_id]);
      const taken = await db.query('select count(*)::int as n from bookings where class_id = $1', [c.id]);
      c.teacher = teacher.rows[0].name;
      c.places_left = c.capacity - taken.rows[0].n;
    }
    res.json(classes);
  });

  app.post('/api/bookings', signedIn, async (req, res) => {
    const { rows: [c] } = await db.query('select * from classes where id = $1', [req.body.classId]);
    const { rows: [t] } = await db.query('select count(*)::int as n from bookings where class_id = $1', [c.id]);
    if (t.n >= c.capacity) return res.status(409).json({ error: 'This class is full' });
    const { rows: [b] } = await db.query('insert into bookings (customer_id, class_id, amount_cents) values ($1,$2,$3) returning *', [req.customer.id, c.id, c.price_cents]);
    res.status(201).json(b);
  });

  app.get('/api/my-bookings', signedIn, async (req, res) => {
    const { rows } = await db.query('select b.id, b.status, b.amount_cents, c.title, c.starts_at from bookings b join classes c on c.id = b.class_id where b.customer_id = $1 order by c.starts_at', [req.customer.id]);
    res.json(rows);
  });

  app.get('/api/bookings/:id', signedIn, async (req, res) => {
    const { rows } = await db.query('select b.id, b.status, b.amount_cents, c.title, c.starts_at, u.name, u.email, u.phone from bookings b join classes c on c.id = b.class_id join customers u on u.id = b.customer_id where b.id = $1', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  });

  app.get('/api/admin/customers', signedIn, async (req, res) => {
    const { rows } = await db.query('select id, name, email, phone, role from customers order by name');
    res.json(rows);
  });

  app.post('/api/webhooks/payment', async (req, res) => {
    if (req.body.event === 'payment.succeeded') await db.query(`update bookings set status = 'paid' where id = $1`, [req.body.bookingId]);
    res.json({ received: true });
  });

  app.use((err, req, res, next) => res.status(500).json({ error: err.message, stack: err.stack }));
  return app;
}
