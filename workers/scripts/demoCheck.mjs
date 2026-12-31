#!/usr/bin/env node
// LOCAL DEMO end-to-end check. Needs `npm run demo -- --reset` running in another terminal.
// Usage (from workers/):  npm run demo:check
//
// Drives the real screens in headless Microsoft Edge (or Chrome) through the DevTools
// protocol, plus a few API calls. Talks only to localhost / 127.0.0.1.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEMO_PASSWORD, DEMO_PIN, DEMO_ADMIN } from './demoSeed.mjs';

const WEB = 'http://localhost:3000';
const API = 'http://127.0.0.1:8787/api/v1';
const BROWSERS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
let currentBrowser = null;
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  if (!ok && currentBrowser) {
    currentBrowser
      .evaluate(`location.pathname + ' :: ' + document.body.innerText.slice(0, 400).replace(/\\s+/g, ' ')`)
      .then((t) => console.log(`      page: ${t}`))
      .catch(() => {});
    if (currentBrowser.consoleErrors.length) console.log(`      console: ${currentBrowser.consoleErrors.slice(-3).join(' | ')}`);
  }
}

async function api(method, p, token, body) {
  const res = await fetch(`${API}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}
const login = async (email) => (await api('POST', '/auth/login', null, { email, password: DEMO_PASSWORD })).json?.data?.accessToken;

// ─── Minimal DevTools-protocol driver ───────────────────────────────────────

async function startBrowser() {
  const exe = BROWSERS.find((b) => fs.existsSync(b));
  if (!exe) throw new Error('No Edge or Chrome found for the browser check');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'fts-demo-browser-'));
  const port = 9300 + Math.floor(Math.random() * 500);
  const proc = spawn(exe, [
    '--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--window-size=420,900', 'about:blank',
  ], { stdio: 'ignore' });
  let target;
  for (let i = 0; i < 60 && !target; i++) {
    await sleep(250);
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      target = list.find((t) => t.type === 'page');
    } catch {}
  }
  if (!target) throw new Error('Browser did not start');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0;
  const pending = new Map();
  const consoleErrors = [];
  let currentUrl = 'about:blank';
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    } else if (msg.method === 'Page.frameNavigated' && !msg.params.frame.parentId) {
      currentUrl = msg.params.frame.url;
    } else if (msg.method === 'Runtime.exceptionThrown') {
      consoleErrors.push(`[${currentUrl}] ${msg.params.exceptionDetails?.exception?.description ?? 'exception'}`);
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      const text = msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ');
      // Expected: the API answers 4xx for refused actions (wrong PIN etc.); the browser logs those.
      if (!/Failed to load resource|status of 4\d\d/.test(text)) consoleErrors.push(`[${currentUrl}] ${text.slice(0, 6000)}`);
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const n = ++id;
    pending.set(n, { resolve, reject });
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  await send('Page.enable');
  await send('Runtime.enable');
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'evaluate failed');
    return r.result.value;
  };
  const b = {
    consoleErrors,
    evaluate,
    async goto(url) {
      await send('Page.navigate', { url });
      await b.waitFor(`document.readyState === 'complete'`, 30000);
    },
    async waitFor(expr, timeout = 20000) {
      const end = Date.now() + timeout;
      while (Date.now() < end) {
        try { if (await evaluate(`Boolean(${expr})`)) return true; } catch {}
        await sleep(200);
      }
      return false;
    },
    waitText: (text, timeout) =>
      b.waitFor(`document.body && document.body.innerText.toLowerCase().includes(${JSON.stringify(text.toLowerCase())})`, timeout),
    text: () => evaluate('document.body.innerText'),
    /** Click the last visible, enabled button or link whose text contains `label`. */
    async click(label) {
      const ok = await b.waitFor(`[...document.querySelectorAll('button, a')].some(e => e.offsetParent && !e.disabled && e.innerText.trim().includes(${JSON.stringify(label)}))`, 15000);
      if (!ok) throw new Error(`No enabled button "${label}"`);
      await evaluate(`(() => { const all = [...document.querySelectorAll('button, a')].filter(e => e.offsetParent && !e.disabled && e.innerText.trim().includes(${JSON.stringify(label)})); all[all.length - 1].click(); })()`);
    },
    /** Click a button inside the table row whose text contains `rowText`. */
    async clickInRow(rowText, label, container = 'tr') {
      const sel = `[...document.querySelectorAll(${JSON.stringify(container)})].find(r => r.innerText.includes(${JSON.stringify(rowText)}) && [...r.querySelectorAll('button')].some(e => !e.disabled && e.innerText.trim() === ${JSON.stringify(label)}))`;
      const ok = await b.waitFor(`(${sel})`, 15000);
      if (!ok) throw new Error(`No "${label}" in "${rowText}"`);
      await evaluate(`[...(${sel}).querySelectorAll('button')].find(e => !e.disabled && e.innerText.trim() === ${JSON.stringify(label)}).click()`);
    },
    /** Put a file into a (possibly hidden) file input, like a user picking it. */
    async setFile(selector, filePath) {
      if (!(await b.waitFor(`document.querySelector(${JSON.stringify(selector)})`, 15000))) throw new Error(`No file input ${selector}`);
      const { root } = await send('DOM.getDocument', { depth: -1 });
      const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector });
      await send('DOM.setFileInputFiles', { nodeId, files: [filePath] });
    },
    /** Type into the last field whose label contains `label` (real key input, so React sees it). */
    async type(label, value) {
      const find = `(() => { const ls = [...document.querySelectorAll('label')].filter(l => l.offsetParent && l.innerText.includes(${JSON.stringify(label)})); const l = ls[ls.length - 1]; return l && l.closest('.MuiFormControl-root')?.querySelector('input, textarea'); })()`;
      if (!(await b.waitFor(find, 15000))) throw new Error(`No field "${label}"`);
      await evaluate(`(() => { const i = ${find}; i.focus(); i.select && i.select(); })()`);
      await send('Input.insertText', { text: value });
    },
    async setToken(token) {
      await evaluate(`localStorage.clear(); ${token ? `localStorage.setItem('accessToken', ${JSON.stringify(token)});` : ''}`);
    },
    async close() {
      try { ws.close(); } catch {}
      proc.kill();
      await sleep(1500);
      try {
        fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
      } catch {
        // Edge can hold the temp profile briefly after exit; it is only a throwaway temp folder.
      }
    },
  };
  return b;
}

async function uiLogin(b, email) {
  await b.goto(`${WEB}/login`);
  await b.setToken(null);
  await b.goto(`${WEB}/login`);
  await b.type('Email', email);
  await b.type('Password', DEMO_PASSWORD);
  await b.click('Sign In');
  return b.waitFor(`!location.pathname.startsWith('/login')`, 20000);
}

async function main() {
  // ─── 0. Servers up, demo mode on, window open ────────────────────────────
  const status = await api('GET', '/demo/status');
  check('API is running in local demo mode', status.json?.data?.demo === true, JSON.stringify(status.json?.data));
  if (!status.json?.data?.demo) process.exit(1);
  const adminToken = await login(DEMO_ADMIN.email);
  check('admin logs in (API)', !!adminToken);
  const real = new Date(Date.now() + 3 * 3600 * 1000); // Nairobi wall clock
  const day8 = `${real.getUTCFullYear()}-${String(real.getUTCMonth() + 1).padStart(2, '0')}-08`;
  const clock = await api('PUT', '/demo/clock', adminToken, { date: day8, time: '10:00' });
  check('demo date moved into the window', clock.json?.data?.nairobiDay === 8, day8);
  const page = await fetch(`${WEB}/login`);
  check('frontend serves /login', page.status === 200, String(page.status));

  const b = await startBrowser();
  currentBrowser = b;
  try {
    // ─── 1. Student with carry-over withdraws (SIMULATED) ──────────────────
    check('Amina signs in', await uiLogin(b, 'amina@students.demo.example'));
    await b.goto(`${WEB}/student/upkeep`);
    check('upkeep screen loads', await b.waitText('Available to withdraw'));
    check('SIMULATED banner is shown', await b.waitText('PAYMENTS ARE SIMULATED'));
    check('balance includes carry-over (KSh 12,000)', await b.waitText('KSh 12,000'));
    check('window shows as open', await b.waitText('open now'));
    await b.click('Request KSh 12,000');
    await b.type('PIN', DEMO_PIN);
    await b.click('Confirm');
    check('payment result says SIMULATED, no real money', await b.waitText('no real money was sent'));
    check('history shows Paid', await b.waitFor(`[...document.querySelectorAll('tr')].some(r => r.innerText.includes('Paid') && r.innerText.includes('SIMULATED') && r.innerText.includes('12,000'))`));
    check('request button now blocked for this month', await b.waitText('already requested upkeep'));

    // ─── 2. Admin: approve, verify number, create allowance, resume, settings ─
    check('admin signs in', await uiLogin(b, DEMO_ADMIN.email));
    await b.goto(`${WEB}/admin/allowances`);
    check('admin allowances screen loads', await b.waitText('Students'));
    check('demo controls are shown', await b.waitText('Demo controls'));
    check('funding card is shown', await b.waitText('Funding'));
    await b.clickInRow('Cynthia', 'Approve account');
    check('Cynthia approved', await b.waitFor(`[...document.querySelectorAll('tr')].some(r => r.innerText.includes('Cynthia') && r.innerText.includes('Approved'))`));
    await b.clickInRow('David', 'Confirm approval');
    check('David approval confirmed', await b.waitFor(`[...document.querySelectorAll('tr')].some(r => r.innerText.includes('David') && r.innerText.includes('Approved'))`));
    await b.clickInRow('Brian', 'Verify number');
    await b.click('Verify');
    check('Brian number verified', await b.waitFor(`[...document.querySelectorAll('tr')].some(r => r.innerText.includes('Brian') && r.innerText.includes('Number verified'))`));
    await b.clickInRow('Brian', 'Create allowance');
    check('Brian allowance created', await b.waitFor(`[...document.querySelectorAll('tr')].some(r => r.innerText.includes('Brian') && r.innerText.includes('Allowance active'))`));
    await b.clickInRow('Esther', 'Resume');
    check('Esther resumed', await b.waitFor(`[...document.querySelectorAll('tr')].some(r => r.innerText.includes('Esther') && r.innerText.includes('Allowance active'))`));
    await b.clickInRow('Hassan', 'Pause');
    await b.type('Reason', 'Demo: checking school attendance');
    await b.click('Pause');
    check('Hassan paused with reason', await b.waitText('Paused: Demo: checking school attendance'));
    const settings = await api('GET', '/allowances/settings', adminToken);
    check('settings show KSh 6,000 and 6th-13th', settings.json?.data?.upkeepMonthlyKes === 6000 && settings.json?.data?.windowStartDay === 6 && settings.json?.data?.windowEndDay === 13);

    // ─── 3. Brian (just set up) withdraws ───────────────────────────────────
    check('Brian signs in', await uiLogin(b, 'brian@students.demo.example'));
    await b.goto(`${WEB}/student/upkeep`);
    check('Brian sees KSh 6,000', await b.waitText('KSh 6,000'));
    await b.click('Request KSh 6,000');
    await b.type('PIN', DEMO_PIN);
    await b.click('Confirm');
    check('Brian paid (SIMULATED)', await b.waitText('no real money was sent'));

    // ─── 4. Hassan is paused: request blocked with reason ───────────────────
    check('Hassan signs in', await uiLogin(b, 'hassan@students.demo.example'));
    await b.goto(`${WEB}/student/upkeep`);
    check('Hassan sees pause reason, button off', await b.waitText('Your allowance is paused: Demo: checking school attendance'));

    // ─── 5. Felix: simulated failure, money returns ─────────────────────────
    check('Felix signs in', await uiLogin(b, 'felix@students.demo.example'));
    await b.goto(`${WEB}/student/upkeep`);
    await b.click('Request KSh 6,000');
    await b.type('PIN', DEMO_PIN);
    await b.click('Confirm');
    check('Felix sees failure and money back', await b.waitText('The money is back in your balance'));
    check('Felix balance restored to KSh 6,000', await b.waitFor(`document.querySelector('[data-testid=balance]')?.innerText.includes('6,000')`));

    // ─── 6. Wrong PIN is refused ────────────────────────────────────────────
    await b.click('Request KSh 6,000');
    await b.type('PIN', '9999');
    await b.click('Confirm');
    check('wrong PIN refused with attempts left', await b.waitText('Wrong PIN'));
    await b.click('Cancel');

    // ─── 7. Grace: timeout stays processing, admin queue settles it ─────────
    check('Grace signs in', await uiLogin(b, 'grace@students.demo.example'));
    await b.goto(`${WEB}/student/upkeep`);
    await b.click('Request KSh 6,000');
    await b.type('PIN', DEMO_PIN);
    await b.click('Confirm');
    check('Grace told it is processing, not to retry', await b.waitText('Please do not request again'));
    check('admin signs in again', await uiLogin(b, DEMO_ADMIN.email));
    await b.goto(`${WEB}/admin/payouts`);
    check('payouts screen shows a processing payout', await b.waitText('Processing'));
    await b.click('Run payout queue');
    check('queue run reports results', await b.waitText('Paid '));
    const graceRow = await b.waitFor(`[...document.querySelectorAll('tr')].some(r => r.innerText.includes('Grace') && r.innerText.includes('Paid') && r.innerText.includes('SIMULATED'))`);
    check('Grace payout settled as Paid (SIMULATED), never resent', graceRow);

    // ─── 8. Part B: medical and fees ────────────────────────────────────────
    const CARD = '[data-testid^="queue-"]';
    await b.goto(`${WEB}/admin/support`);
    check('admin medical & fees queue loads', await b.waitText('overdue receipts'));
    check('overdue receipt is first in the queue', await b.waitFor(`document.querySelector('${CARD}')?.dataset.testid === 'queue-RECEIPT_OVERDUE-demo-med-amina'`));
    await b.clickInRow('Brian', 'Approve and pay', CARD);
    await b.click('Approve');
    check('Brian medical approved and paid (SIMULATED)', await b.waitText('Approved Brian Otieno. Payment sent (SIMULATED)'));
    await b.clickInRow('Esther', 'Approve over limit…', CARD);
    check('over-limit approval asks for a separate note', await b.waitText('Separate approval: over the monthly medical limit'));
    await b.type('Why is the extra amount approved?', 'Hospital bill seen; admitted two nights');
    await b.click('Approve over limit');
    check('Esther over-limit medical paid (SIMULATED)', await b.waitText('Approved Esther Njeri. Payment sent (SIMULATED)'));

    const pdfPath = path.join(os.tmpdir(), 'fts-demo-receipt.pdf');
    fs.writeFileSync(pdfPath, `%PDF-1.4\n% demo receipt ${Date.now()}\n%%EOF\n`);
    check('Hassan signs in', await uiLogin(b, 'hassan@students.demo.example'));
    await b.goto(`${WEB}/student/support`);
    check('Hassan told to upload his fee receipt first', await b.waitText('Upload the receipt before your next fee request'));
    await b.setFile('[data-testid="upload-RECEIPT-demo-fee-hassan"]', pdfPath);
    check('Hassan receipt uploaded through the screen', await b.waitText('Receipt submitted'));

    check('Amina signs in again', await uiLogin(b, 'amina@students.demo.example'));
    await b.goto(`${WEB}/student/support`);
    check('Amina sees her receipt is overdue', await b.waitText('Receipt overdue'));
    await b.setFile('[data-testid="upload-RECEIPT-demo-med-amina"]', pdfPath); // same file as Hassan
    check('re-used file is flagged as a duplicate', await b.waitText('uploaded before'));
    await b.type('Amount (KSh)', '1500');
    await b.type('Reason', 'Eye check-up and new glasses');
    await b.click('Send request');
    check('new medical request sent from the form', await b.waitText('Request sent'));

    check('admin signs in for review', await uiLogin(b, DEMO_ADMIN.email));
    await b.goto(`${WEB}/admin/support`);
    check('duplicate receipt is flagged for the admin', await b.waitText('Possible duplicate (another student)'));
    await b.clickInRow('Hassan', 'Accept', CARD);
    check('admin accepts Hassan receipt', await b.waitFor(`![...document.querySelectorAll('${CARD}')].some(c => c.innerText.includes('Hassan') && c.innerText.includes('Receipt to check'))`));
    await b.goto(`${WEB}/admin/payouts`);
    check('monthly export button is shown', await b.waitText('Download monthly export'));
    const month = day8.slice(0, 7);
    const exp = await fetch(`${API}/exports/monthly?month=${month}`, { headers: { Authorization: `Bearer ${adminToken}` } });
    const csv = await exp.text();
    check('monthly export downloads with SIMULATED rows labelled', exp.status === 200 && csv.includes('SIMULATED - not real money') && csv.includes('medical'), `${exp.status}`);
    const oldPage = await (async () => { await b.goto(`${WEB}/student/requests/new`); return b.waitFor(`location.pathname !== '/student/requests/new'`, 15000); })();
    check('old "new request" page is retired (redirects)', oldPage);

    // ─── 9. Awaiting funds ──────────────────────────────────────────────────
    await b.goto(`${WEB}/admin/allowances`);
    await b.type('Simulated float (KSh)', '1000');
    await b.click('Set float');
    check('funding warning appears when float is low', await b.waitFor(`/short/.test(document.querySelector('[data-testid=funding-level]')?.innerText ?? '')`));
    check('Esther signs in', await uiLogin(b, 'esther@students.demo.example'));
    await b.goto(`${WEB}/student/upkeep`);
    await b.click('Request KSh');
    await b.type('PIN', DEMO_PIN);
    await b.click('Confirm');
    check('Esther told it waits for funds', await b.waitText('as soon as the organisation has funds'));

    // ─── 10. No money data kept in the browser ──────────────────────────────
    const stored = await b.evaluate(`(async () => ({ ls: Object.keys(localStorage), caches: 'caches' in self ? (await Promise.all((await caches.keys()).map(async k => (await (await caches.open(k)).keys()).map(r => r.url)))).flat() : [] }))()`);
    const apiCached = stored.caches.filter((u) => u.includes('/api/'));
    check('nothing from the API is in Cache Storage', apiCached.length === 0, apiCached.join(', '));
    check('localStorage holds only auth tokens', stored.ls.every((k) => ['accessToken', 'refreshToken'].includes(k)), stored.ls.join(', '));
    check('no uncaught page errors', b.consoleErrors.length === 0, `${b.consoleErrors.length} error(s)`);
    for (const e of b.consoleErrors.slice(0, 3)) console.log(`      ${e.slice(0, 300)}`);
    if (b.consoleErrors.length) {
      const file = path.join(os.tmpdir(), 'fts-demo-check-errors.txt');
      fs.writeFileSync(file, b.consoleErrors.join('\n\n----\n\n'));
      console.log(`      full text: ${file}`);
    }
  } finally {
    await b.close();
    await api('PUT', '/demo/clock', adminToken, { reset: true }).catch(() => {});
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error('FAIL ', e.message);
  console.log(`\n${results.filter((r) => r.ok).length}/${results.length + 1} checks passed`);
  process.exit(1);
});
