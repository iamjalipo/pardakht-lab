import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { normalizeConfig, loadConfig } from '../lib/config.mjs';
import { RULES, renderReport, summarize } from '../lib/report.mjs';
import { Lab } from '../lib/runner.mjs';
import { NEEDS_RECONCILE, buildScenarios, selectScenarios } from '../lib/scenarios.mjs';
import { assertLocal, runHook } from '../lib/util.mjs';
import { startApp } from './reference-app.mjs';

const SOURCE = fileURLToPath(new URL('../', import.meta.url));
const { list } = buildScenarios();
// A gateway whose verify does not compare amounts: the app has to.
const ECHO = { name: 'echo', verify: { fields: { paymentId: 'payment_id' } } };

const appConfig = (url, extra = {}) => ({
  baseUrl: url,
  createOrder: { method: 'POST', url: '/orders', orderId: { path: 'id' }, amount: { path: 'price' } },
  readStatus: { url: '/orders/{{orderId}}', path: 'status', paid: ['paid'], rejected: ['failed'], pending: ['pending'], appliedCount: { path: 'applied' } },
  reconcile: { method: 'POST', url: '/orders/{{orderId}}/reconcile' },
  slowMs: 100,
  parallel: 16,
  ...extra,
});

async function audit(bugs, { extra, select } = {}) {
  const app = await startApp({ bugs });
  const lab = new Lab(normalizeConfig(appConfig(app.url, extra)));
  try {
    app.gateway = await lab.gateway.start(0);
    await lab.checkSetup();
    await lab.start(selectScenarios(lab.scenarios.list, select)).done;
    return { summary: summarize(lab), lab };
  } finally {
    await lab.stop();
    await app.stop();
  }
}
const rules = (summary) => [...new Set(summary.findings.map((f) => f.rule))].sort();

// Each test has its own app and gateway, so they can share the wait.
describe('pardakht-lab', { concurrency: 6 }, () => {
for (const [kind, extra] of [['compares amounts', {}], ['leaves amounts to the app', { gateway: { profile: ECHO } }]]) {
  test(`correct payment code gets no findings when the gateway ${kind}`, async () => {
    const { summary } = await audit([], { extra });
    assert.deepEqual(summary.errors, []);
    assert.deepEqual(summary.findings, []);
    assert.equal(summary.ran, list.length);
    assert.equal(summary.clean, list.length);
    assert.equal(summary.amountCheck.ok, true);
  });
}

for (const [bug, expected, extra] of [
  ['trustCallback', ['unpaid_confirmed', 'confirmed_without_proof', 'paid_rejected']],
  ['anyPaymentId', ['unpaid_confirmed']],
  ['ignoreAmount', ['underpaid_confirmed', 'overpaid_confirmed'], { gateway: { profile: ECHO } }],
  ['failOpen', ['confirmed_without_proof', 'unpaid_confirmed']],
  ['failClosed', ['paid_rejected']],
  ['trustNok', ['paid_rejected']],
  ['hasty', ['late_payment_rejected']],
  ['race', ['applied_wrong_count']],
  ['reconcileTwice', ['applied_wrong_count']],
  ['applyEarly', ['applied_without_paid']],
  ['noReconcile', ['paid_unresolved']],
  ['startCrash', ['start_error']],
]) {
  test(`catches the planted bug: ${bug}`, async () => {
    const { summary } = await audit([bug], { extra });
    assert.deepEqual(summary.errors, []);
    for (const rule of expected) assert.ok(rules(summary).includes(rule), `${rule} missing, got ${rules(summary)}`);
  });
}

test('catches Rial sent where Toman is expected', async () => {
  const app = await startApp({ bugs: ['rial'] });
  const lab = new Lab(normalizeConfig(appConfig(app.url, { gateway: { profile: ECHO } })));
  try {
    app.gateway = await lab.gateway.start(0);
    await assert.rejects(lab.checkSetup(), /not confirmed/);
    assert.deepEqual([lab.amountCheck.ok, lab.amountCheck.expected, lab.amountCheck.sent], [false, 120000, 1200000]);
  } finally {
    await lab.stop();
    await app.stop();
  }
});

const CHECKOUT = { tamper: { json: { product: 7, quantity: 1 }, fields: ['quantity'] } };
for (const [bugs, caught] of [
  [[], []],
  [['trustPrice'], ['tamper/added-price']],
  [['trustDiscount'], ['tamper/added-discount']],
  [['anyQuantity'], ['tamper/quantity/fraction', 'tamper/quantity/negative', 'tamper/quantity/zero']],
  [['anyQuantity', 'freeWhenZero'], ['tamper/quantity/fraction', 'tamper/quantity/negative', 'tamper/quantity/zero']],
]) {
  test(`changing the price in the browser: ${bugs.join(' + ') || 'a correct shop refuses it'}`, async () => {
    const { summary } = await audit(bugs, { extra: CHECKOUT, select: { filter: 'tamper/' } });
    assert.deepEqual(summary.errors, []);
    assert.equal(summary.ran, 8);
    assert.deepEqual(summary.findings.flatMap((f) => [f.rule, ...f.scenarios.sort()]), caught.length ? ['price_tampered', ...caught] : []);
  });
}

test('without a reconcile hook the affected scenarios are reported as not run', async () => {
  const { summary, lab } = await audit([], { extra: { reconcile: undefined } });
  const skipped = list.filter((s) => NEEDS_RECONCILE.includes(s.callback)).length;
  assert.equal(summary.notRun['no reconcile hook is configured'], skipped);
  assert.equal(summary.ran, list.length - skipped);
  assert.deepEqual(summary.findings, []);
  assert.match(renderReport(summary, { lang: 'fa' }), /اجرا نشد/);
  assert.equal(lab.job.running, false);
});

test('scenario ids are unique and every rule has text in both languages', () => {
  assert.equal(new Set(list.map((s) => s.id)).size, list.length);
  for (const rule of Object.values(RULES)) for (const lang of ['en', 'fa']) assert.equal(rule[lang].length, 2);
  assert.ok(selectScenarios(list, { level: 'quick' }).length < list.length / 5);
});

test('explains configuration mistakes instead of reporting them as payment bugs', async () => {
  const bad = (extra) => () => normalizeConfig(appConfig('http://127.0.0.1:1', extra));
  assert.equal(normalizeConfig(appConfig('http://127.0.0.1:1', { gateway: { profile: 'zarinpal-style' } })).profile.name, 'zarinpal-style');
  assert.throws(bad({ tamper: { json: { quantity: 1 }, fields: ['price'] } }), /"price" is not in the request/);
  assert.throws(bad({ tamper: { fields: ['price'] } }), /checkout request/);
  assert.throws(bad({ gateway: { profile: 'nope' } }), /Unknown gateway profile.*zarinpal-style/);
  assert.throws(bad({ createOrder: { url: '/orders', amount: { path: 'price' }, amountUnit: 'usd' } }), /amountUnit/);
  assert.throws(bad({ createOrder: { url: '/orders', orderId: { match: '(' } } }), /orderId\.match/);
  await assert.rejects(runHook({ url: '/orders' }, {}, { name: 'createOrder' }), /not a valid URL/);

  const app = await startApp();
  const lab = new Lab(normalizeConfig(appConfig(app.url, { createOrder: { method: 'POST', url: '/orders', orderId: { path: 'id' }, amount: { path: 'status' } } })));
  const other = new Lab(normalizeConfig(appConfig(app.url)));
  try {
    app.gateway = await lab.gateway.start(0);
    await assert.rejects(lab.checkSetup(), /plain number/);
    await assert.rejects(other.gateway.start(Number(new URL(app.gateway).port)), /already in use/);
  } finally {
    await lab.stop();
    await app.stop();
  }
});

test('order ids are encoded in URLs, and callbacks can be JSON', async () => {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    seen.push([req.url, req.headers['content-type'], body]);
    res.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const { gateway } = new Lab(normalizeConfig(appConfig(baseUrl, { gateway: { profile: { callback: { method: 'POST', format: 'json' } } } })));
  try {
    await runHook({ url: '/orders/{{orderId}}' }, { orderId: 'A/1#2' }, { baseUrl, name: 'readStatus' });
    await gateway.start(0);
    const ask = await fetch(`${gateway.url}/request`, { method: 'POST', body: JSON.stringify({ amount: 5, callback_url: `${baseUrl}/hook` }) });
    const { payment_id: id, pay_url: page } = await ask.json();
    assert.match(await (await fetch(`${page}?choose=paid`)).text(), /HTTP 200/);
    assert.equal(seen[0][0], '/orders/A%2F1%232');
    assert.deepEqual(seen[1], ['/hook', 'application/json', JSON.stringify({ payment_id: id, status: 'OK' })]);
  } finally {
    await gateway.stop();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('refuses other hosts, paths outside the project, and commands that were not allowed', async () => {
  for (const url of ['https://example.com/', 'http://127.0.0.1.example.com/', 'http://10.0.0.5/', 'file:///etc/passwd', 'http://localhost@example.com/']) {
    assert.throws(() => assertLocal(url, 'URL'), /this machine/);
  }
  for (const url of ['http://localhost:8000/', 'http://127.0.0.1/', 'http://[::1]:3000/']) assertLocal(url, 'URL');
  assert.throws(() => loadConfig('../secret.json', SOURCE), /outside the project/);
  await assert.rejects(runHook({ command: ['node', '-v'] }, {}, { cwd: SOURCE, name: 'createOrder' }), /off by default/);
});

test('works over MCP from start to report', async () => {
  const app = await startApp({ bugs: ['trustCallback'] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pardakht-lab-'));
  fs.writeFileSync(path.join(dir, 'pardakht-lab.json'), JSON.stringify(appConfig(app.url)));
  const child = spawn(process.execPath, [path.join(SOURCE, 'server.mjs')], { env: { ...process.env, PARDAKHT_LAB_DIR: dir }, stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map();
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    waiting.get(message.id)(message);
  });
  let id = 0;
  const call = (method, params) => new Promise((resolve) => {
    id += 1;
    waiting.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const tool = async (name, args) => (await call('tools/call', { name, arguments: args })).result;
  try {
    assert.equal((await call('initialize', { protocolVersion: '1999-01-01' })).result.protocolVersion, '2025-06-18');
    assert.match((await tool('run_scenarios', { level: 'ful' })).content[0].text, /level must be one of/);
    assert.match((await tool('get_report', { language: 'fa' })).content[0].text, /Unknown option/);
    const manifest = JSON.parse(fs.readFileSync(new URL('../hub/hub.json', import.meta.url), 'utf8'));
    const { tools } = (await call('tools/list')).result;
    assert.deepEqual(tools.map((t) => t.name), manifest.mcp.tools.map((t) => t.name));
    assert.equal((await tool('run_scenarios', {})).isError, true);
    const started = await tool('start_gateway', { port: 41873 });
    assert.match(started.content[0].text, /http:\/\/127\.0\.0\.1:41873/);
    app.gateway = 'http://127.0.0.1:41873';
    assert.match((await tool('check_setup', {})).content[0].text, /^Connected/);
    const done = await tool('run_scenarios', { level: 'quick', lang: 'fa' });
    assert.match(done.content[0].text, /سفارش پرداخت‌نشده تأیید شد/);
    assert.match((await tool('get_report', { scenario: 'cancelled/forged/correct/exact/ok' })).content[0].text, /unpaid_confirmed/);
    assert.match((await tool('stop_gateway', {})).content[0].text, /Restore/);
    assert.equal((await call('tools/call', { name: 'constructor' })).error.code, -32602);
  } finally {
    const closed = new Promise((resolve) => child.once('close', resolve));
    child.stdin.end();
    await closed; // Windows keeps the folder locked until the server has exited
    await app.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
});
