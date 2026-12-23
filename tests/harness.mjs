// Starts a version with a fresh database, sends requests and keeps every request and answer as evidence.
import http from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHmac, randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { createDb } from '../shared/db.js';

export const MAYA = 'maya.hart@example.com';
export const OWNER = 'owner@example.com';
export const PASSWORD = 'demo-pass-1';
export const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];

const here = process.cwd();
// Evidence never shows a whole session token, or where the app lies on the tester's computer.
const clean = (text) => String(text).replaceAll(`file://${here}`, '<app folder>').replaceAll(here, '<app folder>')
  .replace(/\b([a-f0-9]{6})[a-f0-9]{42}\b/g, '$1…').replace(/\s+/g, ' ').trim();
const short = (text, most) => (text.length > most ? `${text.slice(0, most)}…` : text);

let pg; // one database program for all tests in this process, emptied and filled again for each
export const changesOf = (version) => (existsSync(`${version}/changes.sql`) ? readFileSync(`${version}/changes.sql`, 'utf8') : '');

// folder: another place to take the server file from, for the control run.
export async function start(version, { delayMs = 0, production = false, folder = version } = {}) {
  const { createApp } = await import(`../${folder}/server.js`);
  const changes = changesOf(version);
  const db = await createDb({ delayMs, changes, pg: (pg ??= new PGlite()) });
  const webhookSecret = randomBytes(32).toString('hex');
  const logged = [];
  const app = createApp({ db, webDir: `dist/${version}`, webhookSecret, production, log: (...line) => logged.push(line.join(' ')) });
  // Two addresses on this computer, 127.0.0.1 and ::1, stand in for two visitors. Nothing is open to the network.
  const listen = (host, port) => new Promise((ok, no) => { const s = app.listen(port, host, () => ok(s)); s.on('error', no); });
  const first = await listen('127.0.0.1', 0);
  const port = first.address().port;
  const servers = [first, await listen('::1', port)];
  const sent = [];

  const call = (path, { as, method = 'GET', body, raw, headers = {}, from = '127.0.0.1', who = as ? 'signed in' : 'signed out' } = {}) => new Promise((ok, no) => {
    const payload = raw ?? (body === undefined ? undefined : JSON.stringify(body));
    const t = performance.now();
    // node:http sends the path exactly as written, also "/../", which fetch would tidy up first.
    const req = http.request({ host: from, port, path, method, agent: false, headers: { ...(payload !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}), ...(as ?? {}), ...headers } }, (res) => {
      const parts = [];
      res.on('data', (d) => parts.push(d));
      res.on('end', () => {
        const text = Buffer.concat(parts).toString();
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        const answer = { status: res.statusCode, headers: res.headers, text, json, ms: performance.now() - t };
        sent.push({ who, from, method, path, payload, headers, answer });
        ok(answer);
      });
    });
    req.on('error', no);
    if (payload !== undefined) req.write(payload);
    req.end();
  });

  const signIn = async (email, { password = PASSWORD, from } = {}) => {
    const r = await call('/api/sign-in', { method: 'POST', body: { email, password }, from });
    if (r.status !== 200) return null;
    return r.json.token ? { Authorization: `Bearer ${r.json.token}` } : { Cookie: r.headers['set-cookie'][0].split(';')[0] };
  };

  // A payment message as the provider would sign it: the way each version expects it.
  const signed = (message, { at = Math.floor(Date.now() / 1000), secret = webhookSecret } = {}) => {
    const raw = JSON.stringify(message);
    return { method: 'POST', raw, headers: { 'x-payment-signature': `t=${at},v1=${createHmac('sha256', secret).update(`${at}.${raw}`).digest('hex')}` } };
  };

  const evidence = (most = 400) => {
    const line = (x) => {
      const extra = Object.entries(x.headers).map(([k, v]) => `> ${k}: ${clean(v)}\n`).join('');
      return `> ${x.method} ${x.path}   (${x.who}${x.from === '::1' ? ', second address' : ''})\n${extra}${x.payload === undefined ? '' : `> ${short(clean(x.payload), most)}\n`}< ${x.answer.status} ${short(clean(x.answer.text), most)}`;
    };
    const show = sent.length <= 14 ? sent.map(line) : [...sent.slice(0, 6).map(line), `… ${sent.length - 10} more requests of this kind …`, ...sent.slice(-4).map(line)];
    return show.join('\n\n');
  };

  return { version, db, call, signIn, signed, logged, sent, evidence, app, stop: async () => { await Promise.all(servers.map((s) => new Promise((done) => s.close(done)))); } };
}

export function save(version, name, text) {
  mkdirSync(`evidence/${version}`, { recursive: true });
  writeFileSync(`evidence/${version}/${name}.txt`, `${text}\n`);
}
