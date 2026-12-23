import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { normalizeConfig, loadConfig } from '../lib/config.mjs';
import { RULES, renderReport, summarize } from '../lib/report.mjs';
import { Lab } from '../lib/runner.mjs';
import { buildScenarios, selectScenarios } from '../lib/scenarios.mjs';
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
    await lab.start(selectScenarios(list, select)).done;
    return { summary: summarize(lab), lab };
  } finally {
    await lab.stop();
    await app.stop();
  }
}
const rules = (summary) => [...new Set(summary.findings.map((f) => f.rule))].sort();

// Each test has its own app and gateway, so they can share the wait.
describe('pardakht-lab', { concurrency: 6 }, () => {
test('correct payment code gets no findings in any scenario, with either kind of gateway', async () => {
  for (const extra of [{}, { gateway: { profile: ECHO } }]) {
    const { summary } = await audit([], { extra });
    assert.deepEqual(summary.errors, []);
    assert.deepEqual(summary.findings, []);
    assert.equal(summary.ran, list.length);
    assert.equal(summary.clean, list.length);
    assert.equal(summary.amountCheck.ok, true);
  }
});

for (const [bug, expected, extra] of [
  ['trustCallback', ['unpaid_confirmed', 'confirmed_without_proof', 'paid_rejected']],
  ['anyPaymentId', ['unpaid_confirmed']],
  ['ignoreAmount', ['underpaid_confirmed', 'overpaid_confirmed'], { gateway: { profile: ECHO } }],
  ['failOpen', ['confirmed_without_proof', 'unpaid_confirmed']],
  ['failClosed', ['paid_rejected']],
  ['trustNok', ['paid_rejected']],
  ['hasty', ['late_payment_rejected']],
  ['race', ['applied_wrong_count']],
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

test('without a reconcile hook the affected scenarios are reported as not run', async () => {
  const { summary, lab } = await audit([], { extra: { reconcile: undefined } });
  const skipped = list.filter((s) => ['late', 'missing'].includes(s.callback)).length;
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
  const child = spawn(process.execPath, [path.join(SOURCE, 'server.mjs')], { cwd: dir, stdio: ['pipe', 'pipe', 'inherit'] });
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
    assert.equal((await call('initialize', { protocolVersion: '2025-06-18' })).result.serverInfo.name, 'pardakht-lab');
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
