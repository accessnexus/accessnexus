// Runs the integration suites on disposable Supabase Postgres + PostgREST containers.
//
//   npm run test:integration              # Postgres 15 and 17, side by side
//   npm run test:integration -- --pg 17   # one version
//
// It never uses an existing database (the suites DROP the public schema), and a skipped
// test is a failure: a suite that did not run proves nothing. Needs Docker and a build.

import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const IMAGES = {
  15: 'ghcr.io/supabase/postgres:15.19.0.007',
  17: 'ghcr.io/supabase/postgres:17.11.0.018',
};
const POSTGREST = 'postgrest/postgrest:v12.2.3';

const args = process.argv.slice(2);
const versions = args.length === 0 ? Object.keys(IMAGES) : [args[1]];
if (args.length > 0 && (args[0] !== '--pg' || args.length !== 2 || !(args[1] in IMAGES))) {
  console.error(`Usage: node scripts/integration.mjs [--pg ${Object.keys(IMAGES).join('|')}]`);
  process.exit(1);
}

const scratch = mkdtempSync(join(tmpdir(), 'accessnexus-integration-'));
const containers = [];
function cleanUp() {
  if (containers.length > 0) spawnSync('docker', ['rm', '-f', ...containers.splice(0)], { stdio: 'ignore' });
  rmSync(scratch, { recursive: true, force: true });
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { cleanUp(); process.exit(1); });

function run(label, command, argv, env = {}) {
  return new Promise((done, fail) => {
    const child = spawn(command, argv, { env: { ...process.env, ...env } });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('error', fail);
    child.on('close', (code) => (code === 0 ? done(output) : fail(new Error(`${label} exited with ${code}\n${output}`))));
  });
}

function freePort() {
  return new Promise((done, fail) => {
    const server = createServer().on('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}

async function test(version) {
  const dbPort = await freePort();
  const restPort = await freePort();
  const db = `accessnexus-integration-pg${version}-${process.pid}`;
  const rest = `${db}-rest`;
  const url = `postgres://postgres:postgres@127.0.0.1:${dbPort}/postgres`;
  containers.push(db, rest);

  await run('test-db up', process.execPath, ['dist/cli/index.js', 'test-db', 'up', '--name', db, '--port', String(dbPort), '--image', IMAGES[version]]);
  await run('PostgREST role', 'docker', ['exec', db, 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-c',
    "ALTER ROLE authenticator WITH LOGIN PASSWORD 'postgres'"]);
  await run('PostgREST', 'docker', ['run', '-d', '--rm', '--name', rest, '--network', 'host',
    '-e', `PGRST_DB_URI=postgres://authenticator:postgres@127.0.0.1:${dbPort}/postgres`,
    '-e', 'PGRST_DB_ANON_ROLE=anon', '-e', 'PGRST_DB_SCHEMAS=public', '-e', `PGRST_SERVER_PORT=${restPort}`,
    '-e', 'PGRST_JWT_SECRET=accessnexus-test-jwt-secret-at-least-32-chars', POSTGREST]);
  let up = false;
  for (let i = 0; i < 30 && !up; i++) {
    up = await fetch(`http://127.0.0.1:${restPort}/`).then((r) => r.ok, () => false);
    if (!up) await new Promise((r) => setTimeout(r, 1000));
  }
  if (!up) throw new Error('PostgREST did not become ready within 30 seconds');

  const report = join(scratch, `pg${version}.json`);
  await run('vitest', process.execPath, ['node_modules/vitest/vitest.mjs', 'run', 'integration', 'migration-discard',
    '--reporter=default', '--reporter=json', `--outputFile.json=${report}`],
  { ACCESSNEXUS_TEST_DB_URL: url, ACCESSNEXUS_TEST_REST_URL: `http://127.0.0.1:${restPort}` });
  const { numTotalTests: total, numPassedTests: passed } = JSON.parse(readFileSync(report, 'utf-8'));
  if (total === 0 || passed !== total) throw new Error(`${total - passed} of ${total} integration tests did not run`);
  return passed;
}

let failed = false;
try {
  const results = await Promise.allSettled(versions.map(test));
  results.forEach((result, i) => {
    if (result.status === 'fulfilled') console.log(`✓ Postgres ${versions[i]}: ${result.value} integration tests passed`);
    else {
      failed = true;
      console.error(`✗ Postgres ${versions[i]}: ${result.reason.message}`);
    }
  });
} finally {
  cleanUp();
}
process.exit(failed ? 1 : 0);
