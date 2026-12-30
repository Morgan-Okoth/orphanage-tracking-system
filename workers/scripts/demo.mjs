#!/usr/bin/env node
// LOCAL DEMO. Usage (from workers/):  npm run demo            start (seeds on first run)
//                                     npm run demo -- --reset  wipe the demo database and reseed
//
// Starts the API (wrangler dev, wrangler.demo.toml, local D1 in .wrangler/demo) and the
// frontend (next dev) on this machine only. Payments are SIMULATED by a mock. Nothing
// is sent anywhere: no payment provider, no email, no SMS. Ctrl+C stops both.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSeedSql, DEMO_ADMIN, DEMO_DDL, DEMO_PASSWORD, DEMO_PIN, DEMO_STUDENTS, studentEmail } from './demoSeed.mjs';

const WORKERS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FRONTEND = path.resolve(WORKERS, '../frontend');
const PERSIST = path.join(WORKERS, '.wrangler', 'demo');
const MARKER = path.join(PERSIST, '.seeded');
const CONFIG = 'wrangler.demo.toml';
const DB = 'fts-demo-db';
const API_PORT = 8787;
const WEB_PORT = 3000;
const MIGRATIONS = [
  '0001_initial_schema.sql',
  '0002_notifications_read_at.sql',
  '0002_donations_table.sql',
  '0003_add_superadmin_role.sql',
  '0004_allowances_ledger_pin.sql',
  '0005_audit_logs_actions.sql',
  '0006_payouts_support.sql',
];

// Run the local CLIs through node directly: no shell, so arguments are passed as-is.
const WRANGLER_BIN = path.join(WORKERS, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const NEXT_BIN = path.join(FRONTEND, 'node_modules', 'next', 'dist', 'bin', 'next');

function wrangler(args) {
  const r = spawnSync(process.execPath, [WRANGLER_BIN, ...args], { cwd: WORKERS, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
  if (r.status !== 0) {
    console.error(r.stdout, r.stderr);
    throw new Error(`wrangler ${args.slice(0, 3).join(' ')} failed`);
  }
}

function d1File(file) {
  wrangler(['d1', 'execute', DB, '--local', '--config', CONFIG, '--persist-to', PERSIST, '--file', file]);
}

async function seed() {
  console.log('Creating the local demo database (made-up data)...');
  fs.mkdirSync(PERSIST, { recursive: true });
  for (const m of MIGRATIONS) {
    process.stdout.write(`  migration ${m}\n`);
    d1File(path.join(WORKERS, 'db', 'migrations', m));
  }
  const sqlPath = path.join(PERSIST, 'seed.sql');
  fs.writeFileSync(sqlPath, DEMO_DDL.join('\n') + '\n' + (await buildSeedSql()));
  console.log('  seed data');
  d1File(sqlPath);
  fs.writeFileSync(MARKER, new Date().toISOString());
}

function banner() {
  const lines = [
    '',
    '================ LOCAL DEMO: PAYMENTS ARE SIMULATED ================',
    `  Open  http://localhost:${WEB_PORT}/login`,
    `  API   http://127.0.0.1:${API_PORT}/api/v1`,
    '',
    `  Every demo account uses password  ${DEMO_PASSWORD}   and PIN  ${DEMO_PIN}`,
    `  Admin    ${DEMO_ADMIN.email}`,
    ...DEMO_STUDENTS.map((s) => `  Student  ${studentEmail(s).padEnd(36)} ${s.note}`),
    '',
    '  Admin > Allowances > Demo controls: move the demo date into the 6th-13th',
    '  window, or lower the simulated float to show "awaiting funds".',
    '  Reset everything:  npm run demo -- --reset',
    '=====================================================================',
    '',
  ];
  console.log(lines.join('\n'));
}

async function main() {
  if (process.argv.includes('--reset')) {
    // Only ever removes the demo's own folder.
    if (path.basename(PERSIST) !== 'demo' || path.basename(path.dirname(PERSIST)) !== '.wrangler') throw new Error('unexpected demo path');
    fs.rmSync(PERSIST, { recursive: true, force: true });
    console.log('Demo database removed.');
  }
  if (!fs.existsSync(MARKER)) await seed();
  if (process.argv.includes('--seed-only')) {
    console.log(`Demo database ready in ${PERSIST}`);
    return;
  }
  if (!fs.existsSync(path.join(FRONTEND, 'node_modules'))) {
    console.error('Run "npm install" in frontend/ first.');
    process.exit(1);
  }

  const children = [];
  const api = spawn(
    process.execPath,
    [
      WRANGLER_BIN, 'dev', '--config', CONFIG, '--persist-to', PERSIST, '--ip', '127.0.0.1', '--port', String(API_PORT),
      // Fresh random per run: these never leave this machine and are not stored anywhere.
      '--var', `JWT_SECRET:${randomBytes(32).toString('hex')}`,
      '--var', `ENCRYPTION_KEY:${randomBytes(32).toString('hex')}`,
    ],
    { cwd: WORKERS, stdio: 'inherit' }
  );
  children.push(api);
  const web = spawn(process.execPath, [NEXT_BIN, 'dev', '-H', 'localhost', '-p', String(WEB_PORT)], {
    cwd: FRONTEND,
    stdio: 'inherit',
    env: { ...process.env, NEXT_PUBLIC_API_URL: `http://127.0.0.1:${API_PORT}/api/v1` },
  });
  children.push(web);
  setTimeout(banner, 6000);

  const stop = () => {
    for (const c of children) if (!c.killed) c.kill();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  for (const c of children) c.on('exit', (code) => code && stop());
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
