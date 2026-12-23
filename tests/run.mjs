// Runs the tests on both versions and saves the results and the evidence.
// All of them, several at a time:  npm test
// One of them:                     node tests/run.mjs guessing
import { fork } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { save, start } from './harness.mjs';
import { EVERYDAY, TESTS } from './list.mjs';

async function run({ version, test, task }) {
  const t = TESTS.find((x) => x.id === test);
  const app = await start(version, t); // a fresh app and database for every test
  try {
    if (task) return { works: await EVERYDAY[task](app) };
    const { fault, seen } = await t.run(app);
    if (app.sent.length) save(version, test, `${t.name}\n\n${app.evidence()}${app.logged.length ? `\n\nThe app's own log:\n${app.logged.slice(0, 4).join('\n')}` : ''}`);
    return { fault, requests: app.sent.length, seen };
  } finally { await app.stop(); }
}

if (process.send) {
  process.on('message', async (job) => {
    try { process.send({ job, result: await run(job) }); } catch (e) { process.send({ job, error: e.stack }); }
  });
} else {
  const only = process.argv[2];
  const jobs = [];
  for (const version of ['first', 'second']) {
    for (const t of TESTS) if ((!only || t.id === only) && (!t.only || t.only === version)) jobs.push({ version, test: t.id, alone: t.alone, long: t.long });
    if (!only) for (const task of Object.keys(EVERYDAY)) jobs.push({ version, task });
  }
  if (!only) { rmSync('evidence/first', { recursive: true, force: true }); rmSync('evidence/second', { recursive: true, force: true }); }
  const results = { ranAt: new Date().toISOString(), node: process.version, tests: {}, everyday: {} };
  const keep = ({ version, test, task }, result) => {
    if (task) (results.everyday[task] ??= {})[version] = result.works;
    else { const t = TESTS.find((x) => x.id === test); (results.tests[test] ??= { name: t.name, how: t.how })[version] = result; }
  };

  const queue = jobs.filter((j) => !j.alone).sort((a, b) => Boolean(b.long) - Boolean(a.long)); // the longest first, so nobody waits for it at the end
  const failed = [];
  await Promise.all(Array.from({ length: Math.min(6, availableParallelism() - 2, queue.length) }, () => new Promise((done) => {
    const helper = fork(process.argv[1]);
    const next = () => { const job = queue.shift(); if (job) helper.send(job); else { helper.kill(); done(); } };
    helper.on('message', ({ job, result, error }) => { if (error) failed.push(`${job.version} ${job.test ?? job.task}: ${error}`); else keep(job, result); next(); });
    next();
  })));
  // Tests that measure time come last, with nothing else running beside them.
  for (const job of jobs.filter((j) => j.alone)) keep(job, await run(job));
  if (failed.length) { console.error(failed.join('\n')); process.exit(1); }

  const order = (o, keys) => Object.fromEntries(keys.filter((k) => o[k]).map((k) => [k, o[k]]));
  results.tests = order(results.tests, TESTS.map((t) => t.id));
  results.everyday = order(results.everyday, Object.keys(EVERYDAY));
  mkdirSync('evidence', { recursive: true });
  if (!only) writeFileSync('evidence/results.json', `${JSON.stringify(results, null, 2)}\n`);

  const word = (r) => (r ? (r.fault ? 'FAULT' : 'ok') : '-');
  for (const [id, r] of Object.entries(results.tests)) {
    console.log(id.padEnd(26), word(r.first).padEnd(6), word(r.second));
    if (only || process.env.SHOW) for (const v of ['first', 'second']) if (r[v]) console.log(`   ${v.padEnd(7)}`, JSON.stringify(r[v].seen));
  }
  for (const [name, r] of Object.entries(results.everyday)) console.log((r.first ? 'ok' : 'NO').padEnd(4), (r.second ? 'ok' : 'NO').padEnd(4), name);
  process.exit(0);
}
