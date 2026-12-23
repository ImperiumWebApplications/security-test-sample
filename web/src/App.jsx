import { useEffect, useState } from 'react';
import { openCheckout } from '@payments';
import { endSession } from '@session';

const saved = () => JSON.parse(localStorage.getItem('demo-user') || 'null');

async function api(path, options = {}) {
  const user = saved();
  const res = await fetch(`/api${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(user?.token ? { Authorization: `Bearer ${user.token}` } : {}) },
  });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error || 'Something went wrong');
  return body;
}

const day = (d) => new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(new Date(d));
const time = (d) => new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }).format(new Date(d));
const money = (cents) => `$${(cents / 100).toFixed(2)}`;

export default function App() {
  const [user, setUser] = useState(saved);
  const [view, setView] = useState('classes');
  const [note, setNote] = useState('');

  const signOut = async () => { await endSession(); localStorage.removeItem('demo-user'); setUser(null); setView('classes'); };
  const tabs = [['classes', 'Classes'], ...(user ? [['mine', 'My bookings']] : []), ...(user?.role === 'owner' ? [['customers', 'Customers']] : [])];

  return (
    <>
      <header className="bar">
        <strong>Demo Studio</strong>
        <nav>
          {tabs.map(([id, label]) => (
            <button key={id} className={view === id ? 'tab on' : 'tab'} onClick={() => { setView(id); setNote(''); }}>{label}</button>
          ))}
        </nav>
        {user
          ? <span className="who">{user.name}<button className="link" onClick={signOut}>Sign out</button></span>
          : <button className="tab" onClick={() => setView('sign-in')}>Sign in</button>}
      </header>
      <main>
        {note && <p className="note" role="status">{note}</p>}
        {view === 'classes' && <Classes user={user} setNote={setNote} needSignIn={() => setView('sign-in')} />}
        {view === 'mine' && <Mine setNote={setNote} />}
        {view === 'customers' && <Customers />}
        {view === 'sign-in' && <SignIn onDone={(u) => { localStorage.setItem('demo-user', JSON.stringify(u)); setUser(u); setView('classes'); setNote(`Welcome back, ${u.name.split(' ')[0]}.`); }} />}
      </main>
    </>
  );
}

function Classes({ user, setNote, needSignIn }) {
  const [classes, setClasses] = useState(null);
  const load = () => api('/classes').then(setClasses, (e) => setNote(e.message));
  useEffect(() => { load(); }, []);
  if (!classes) return <p>Loading classes…</p>;

  const book = async (c) => {
    if (!user) return needSignIn();
    try {
      await api('/bookings', { method: 'POST', body: JSON.stringify({ classId: c.id }) });
      setNote(`Booked: ${c.title}, ${day(c.starts_at)} at ${time(c.starts_at)}. Pay from My bookings.`);
    } catch (e) { setNote(e.message); }
    load();
  };
  const days = Object.groupBy(classes, (c) => day(c.starts_at));
  return (
    <>
      <h1>Book a class</h1>
      {Object.entries(days).map(([label, list]) => (
        <section key={label}>
          <h2>{label}</h2>
          <ul className="rows">
            {list.map((c) => (
              <li key={c.id}>
                <span className="time">{time(c.starts_at)}</span>
                <span className="what"><b>{c.title}</b><small>with {c.teacher}</small></span>
                <span className={c.places_left <= 2 ? 'left few' : 'left'}>{c.places_left <= 0 ? 'Full' : `${c.places_left} ${c.places_left === 1 ? 'place' : 'places'} left`}</span>
                <span className="price">{money(c.price_cents)}</span>
                <button className="go" disabled={c.places_left <= 0} onClick={() => book(c)}>Book</button>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </>
  );
}

function Mine({ setNote }) {
  const [rows, setRows] = useState(null);
  useEffect(() => { api('/my-bookings').then(setRows, (e) => setNote(e.message)); }, []);
  if (!rows) return <p>Loading your bookings…</p>;
  return (
    <>
      <h1>My bookings</h1>
      {rows.length === 0 && <p>You have no bookings yet.</p>}
      <ul className="rows">
        {rows.map((b) => (
          <li key={b.id}>
            <span className="time">{time(b.starts_at)}</span>
            <span className="what"><b>{b.title}</b><small>{day(b.starts_at)}</small></span>
            <span className={b.status === 'paid' ? 'left' : 'left few'}>{b.status === 'paid' ? 'Paid' : 'To pay'}</span>
            <span className="price">{money(b.amount_cents)}</span>
            {b.status === 'paid' ? <span className="go ghost" /> : <button className="go" onClick={async () => setNote(await openCheckout(b))}>Pay</button>}
          </li>
        ))}
      </ul>
    </>
  );
}

function Customers() {
  const [rows, setRows] = useState([]);
  useEffect(() => { api('/admin/customers').then(setRows); }, []);
  return (
    <>
      <h1>Customers</h1>
      <table>
        <thead><tr><th>Name</th><th>Email</th><th>Phone</th></tr></thead>
        <tbody>{rows.map((c) => <tr key={c.id}><td>{c.name}</td><td>{c.email}</td><td>{c.phone}</td></tr>)}</tbody>
      </table>
    </>
  );
}

function SignIn({ onDone }) {
  const [error, setError] = useState('');
  const submit = async (e) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    try { onDone(await api('/sign-in', { method: 'POST', body: JSON.stringify(Object.fromEntries(form)) })); }
    catch (err) { setError(err.message); }
  };
  return (
    <form className="card" onSubmit={submit}>
      <h1>Sign in</h1>
      <label>Email<input name="email" type="email" autoComplete="username" required /></label>
      <label>Password<input name="password" type="password" autoComplete="current-password" required /></label>
      {error && <p className="error" role="alert">{error}</p>}
      <button className="go wide">Sign in</button>
    </form>
  );
}
