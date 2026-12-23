// Runs one version on your own computer: node serve.mjs first | second
// DB_DELAY_MS=5 adds the trip to a hosted database, which the local one doesn't have.
import { randomBytes } from 'node:crypto';
import { createDb } from './shared/db.js';
import { changesOf } from './tests/harness.mjs';

const version = process.argv[2] === 'first' ? 'first' : 'second';
const { createApp } = await import(`./${process.env.SERVER_FROM ?? version}/server.js`); // SERVER_FROM is for the control run
const changes = changesOf(version);
const app = createApp({ db: await createDb({ changes, delayMs: Number(process.env.DB_DELAY_MS || 0) }), webDir: `dist/${version}`, webhookSecret: randomBytes(32).toString('hex') });
const port = Number(process.env.PORT || 4310);
app.listen(port, '127.0.0.1', () => console.log(`${version}: http://127.0.0.1:${port}  (maya.hart@example.com or owner@example.com, demo-pass-1)`));
