import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';
import { bundledProfiles, normalizeConfig } from '../lib/config.mjs';
import { summarize } from '../lib/report.mjs';
import { Lab } from '../lib/runner.mjs';
import { selectScenarios } from '../lib/scenarios.mjs';
import { parseRequest, parseXml, signWebhook } from '../lib/wire.mjs';
import { hasDriver, startShop } from './shop.mjs';

async function audit(profile, bugs = [], select = {}) {
  const shop = await startShop(profile.replace(/-style$/, ''), bugs);
  const lab = new Lab(normalizeConfig({
    baseUrl: shop.url,
    createOrder: { method: 'POST', url: '/orders', orderId: { path: 'id' }, amount: { path: 'price' } },
    readStatus: { url: '/orders/{{orderId}}', path: 'status', paid: ['paid'], rejected: ['failed'], pending: ['pending'], appliedCount: { path: 'applied' } },
    reconcile: { method: 'POST', url: '/orders/{{orderId}}/reconcile' },
    gateway: { profile, webhookUrl: '/webhook' },
    slowMs: 60,
    parallel: 16,
  }));
  try {
    shop.gateway = await lab.gateway.start(0);
    await lab.checkSetup();
    await lab.start(selectScenarios(lab.scenarios.list, select)).done;
    return { summary: summarize(lab), lab };
  } finally {
    await lab.stop();
    await shop.stop();
  }
}

describe('gateways', { concurrency: 4 }, () => {
  for (const name of bundledProfiles()) {
    test(`${name}: correct payment code gets no findings in any scenario`, async () => {
      const raw = JSON.parse(fs.readFileSync(new URL(`../profiles/${name}.json`, import.meta.url), 'utf8'));
      assert.equal(raw.name, name);
      assert.ok(raw.title);
      assert.match(raw.checked?.date ?? '', /^\d{4}-\d{2}-\d{2}$/);
      assert.ok(raw.checked.against, 'checked.against must say what the answers were compared with');
      assert.ok(Array.isArray(raw.checked.confirmed) && Array.isArray(raw.checked.unconfirmed));
      assert.ok(hasDriver(name.replace(/-style$/, '')), `add correct payment code for ${name} to test/shop.mjs`);

      const { summary, lab } = await audit(name);
      assert.deepEqual(summary.errors, []);
      assert.deepEqual(summary.findings.map((f) => [f.rule, f.scenarios.slice(0, 3)]), []);
      assert.equal(summary.clean, lab.scenarios.list.length);
      assert.equal(summary.amountCheck.ok, true);
      assert.ok(!lab.gateway.log.some((entry) => entry.kind === 'unknown'));
    });
  }

  for (const [profile, bug, rule, filter] of [
    ['behpardakht-style', 'trustCallbackOrder', 'unpaid_confirmed', '_order/'],
    ['behpardakht-style', 'skipSettle', 'confirmed_not_settled', 'paid/'],
    ['snapppay-style', 'skipSettle', 'confirmed_not_settled', 'paid/genuine'],
    ['sep-style', 'reuseReceipt', 'unpaid_confirmed', 'used_receipt'],
    ['zibal-style', 'ignoreAmount', 'underpaid_confirmed', 'paid/genuine'],
    ['stripe-style', 'noSignature', 'unpaid_confirmed', '/webhook_'],
    ['stripe-style', 'ignorePaymentStatus', 'unpaid_confirmed', 'processing'],
    ['stripe-style', 'trustSessionId', 'unpaid_confirmed', '/forged/'],
  ]) {
    test(`${profile}: catches ${bug}`, async () => {
      const { summary } = await audit(profile, [bug], { filter });
      assert.deepEqual(summary.errors, []);
      assert.ok(summary.findings.some((f) => f.rule === rule), `${rule} missing, got ${summary.findings.map((f) => f.rule)}`);
    });
  }

  test('rejecting an order after returning the money is not a finding', async () => {
    const { summary, lab } = await audit('behpardakht-style', ['reverseWhenUnsure'], { filter: 'paid/genuine/correct/exact/ok/settle-' });
    assert.deepEqual(summary.findings, []);
    assert.equal(lab.results.get('paid/genuine/correct/exact/ok/settle-http500').gateway, 'reversed');
  });

  test('reads JSON, nested forms and XML, and signs like Stripe', () => {
    assert.deepEqual(parseRequest('a[b][0][c]=1&d=2&__proto__[x]=1', new URLSearchParams('q=3')).input, { q: '3', a: { b: { 0: { c: '1' } } }, d: '2' });
    assert.equal({}.x, undefined);
    assert.deepEqual(parseXml('<?xml version="1.0"?><!-- c --><a:r x="1"><b>1 &lt; 2 &#x41;</b><c/><d><![CDATA[<z>]]></d></a:r>'), { r: { b: '1 < 2 A', c: '', d: '<z>' } });
    assert.throws(() => parseXml('<a><b></a>'), /Unexpected/);
    const { signature } = JSON.parse(fs.readFileSync(new URL('../profiles/stripe-style.json', import.meta.url), 'utf8')).webhook;
    // HMAC-SHA256 of '1700000000.{"a":"$&"}' with the key "k", computed with OpenSSL.
    assert.equal(signWebhook(signature, 'k', '{"a":"$&"}', 1_700_000_000_000), `t=1700000000,v1=9c20d438e797be876178b55e4b73f69484361867ab23d008327a3a2d2323bce6`);
  });

  test('a gateway with webhooks asks for the address, and currencies are not mixed', () => {
    const base = { createOrder: {}, readStatus: { path: 's', paid: ['p'], rejected: ['r'], pending: ['w'] } };
    assert.throws(() => normalizeConfig({ ...base, gateway: { profile: 'stripe-style' } }), /webhookUrl/);
    assert.throws(() => normalizeConfig({ ...base, gateway: { profile: 'stripe-style', webhookUrl: 'https://example.com/hook' } }), /this machine/);
    assert.throws(() => normalizeConfig({ ...base, createOrder: { amountUnit: 'major' } }), /can't be compared/);
    const { profile } = normalizeConfig({ ...base, gateway: { profile: { extends: 'zibal-style', name: 'mine', verify: { path: '/v2/verify' } } } });
    assert.deepEqual([profile.name, profile.verify.path, profile.verify.fields.paymentId], ['mine', '/v2/verify', 'trackId']);
  });
});
