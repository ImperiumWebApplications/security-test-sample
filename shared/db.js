// A local Postgres database (PGlite) filled with made-up customers, classes and bookings.
import { PGlite } from '@electric-sql/pglite';
import { scryptSync } from 'node:crypto';

const FIRST = ['Maya','Owen','Lena','Tomas','Priya','Jonas','Ines','Caleb','Nora','Felix','Amara','Ruben','Elsie','Hugo','Yara','Dylan','Mina','Oscar','Tessa','Ivan'];
const LAST = ['Hart','Lindqvist','Okafor','Moreau','Desai','Keller'];
const CLASSES = ['Morning flow','Slow stretch','Strong core','Beginner basics','Evening unwind'];
const TEACHERS = ['Robin Vale','Sam Ortega','Kit Larsen'];

export const hashPassword = (password, salt) => `${salt}:${scryptSync(password, salt, 32).toString('hex')}`;

// delayMs stands in for the trip to a hosted database, which this local one doesn't have.
// changes is the SQL that goes with a version, run after the tables are filled.
// pg is a database that is already running: it is emptied and filled again, which is quicker than starting another.
export async function createDb({ delayMs = 0, changes = '', pg = new PGlite() } = {}) {
  await pg.exec(`
    drop schema public cascade; create schema public;
    create table customers (
      id serial primary key, name text not null, email text unique not null,
      phone text not null, password_hash text not null, role text not null default 'customer'
    );
    create table teachers (id serial primary key, name text not null);
    create table classes (
      id serial primary key, title text not null, teacher_id int not null references teachers(id),
      starts_at timestamptz not null, capacity int not null, price_cents int not null
    );
    create table bookings (
      id serial primary key, customer_id int not null references customers(id),
      class_id int not null references classes(id), status text not null default 'unpaid',
      amount_cents int not null, created_at timestamptz not null default now()
    );
    create table sessions (token text primary key, customer_id int not null references customers(id), expires_at timestamptz);
    create table failed_sign_ins (email text not null, at timestamptz not null default now());
  `);

  // One shared hash keeps the demo quick to start; every demo account uses the password "demo-pass-1".
  // Not for a real app: each account needs its own salt, and scrypt a higher cost than Node's default.
  const hash = hashPassword('demo-pass-1', 'demo-salt');
  const people = [];
  for (const last of LAST) for (const first of FIRST) people.push([`${first} ${last}`, `${first}.${last}@example.com`.toLowerCase()]);
  for (const [i, [name, email]] of people.entries()) {
    await pg.query('insert into customers (name, email, phone, password_hash) values ($1,$2,$3,$4)',
      [name, email, `555-01${String(i % 100).padStart(2, '0')}`, hash]);
  }
  await pg.query(`insert into customers (name, email, phone, password_hash, role) values ('Studio owner','owner@example.com','555-0199',$1,'owner')`, [hash]);
  for (const t of TEACHERS) await pg.query('insert into teachers (name) values ($1)', [t]);

  const monday = Date.UTC(2027, 0, 4, 7, 0);
  for (let i = 0; i < 40; i++) {
    const start = new Date(monday + Math.floor(i / 4) * 864e5 + (i % 4) * 3 * 36e5);
    await pg.query('insert into classes (title, teacher_id, starts_at, capacity, price_cents) values ($1,$2,$3,$4,$5)',
      [CLASSES[i % CLASSES.length], (i % TEACHERS.length) + 1, start.toISOString(), 10, 1400 + (i % 3) * 200]);
  }
  // Class 1 has one place left. The others fill up to different levels.
  for (let c = 1; c <= 40; c++) {
    const taken = c === 1 ? 9 : (c * 7) % 10;
    for (let b = 0; b < taken; b++) {
      await pg.query(`insert into bookings (customer_id, class_id, status, amount_cents) select $1, id, $3, price_cents from classes where id = $2`,
        [((c * 13 + b * 7) % people.length) + 1, c, b % 4 === 0 ? 'unpaid' : 'paid']);
    }
  }

  if (changes) await pg.exec(changes);

  const stats = { queries: 0 };
  const counted = (target) => async (sql, params) => {
    stats.queries++;
    if (delayMs) await new Promise((done) => setTimeout(done, delayMs));
    return target.query(sql, params);
  };
  return {
    stats,
    query: counted(pg),
    transaction: (fn) => pg.transaction((tx) => fn({ query: counted(tx) })),
    close: () => pg.close(),
  };
}
