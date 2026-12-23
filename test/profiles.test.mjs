import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { normalizeConfig } from '../lib/config.mjs';
import { Gateway } from '../lib/gateway.mjs';

const dir = fileURLToPath(new URL('../profiles/', import.meta.url));

function put(target, dotted, value) {
  const keys = dotted.split('.');
  const last = keys.pop();
  keys.reduce((node, key) => (node[key] ??= {}), target)[last] = value;
}

for (const file of fs.readdirSync(dir)) {
  test(`${file} says where it was checked and works as a gateway`, async () => {
    const raw = JSON.parse(fs.readFileSync(dir + file, 'utf8'));
    assert.equal(`${raw.name}.json`, file);
    assert.match(raw.checked?.date ?? '', /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(raw.checked.against, 'checked.against must name the sandbox or the official docs');
    assert.ok(Array.isArray(raw.checked.confirmed) && Array.isArray(raw.checked.unconfirmed));

    const { profile } = normalizeConfig({ createOrder: {}, readStatus: { path: 's', paid: ['p'], rejected: ['r'], pending: ['w'] }, gateway: { profile: raw } });
    const gateway = new Gateway(profile);
    await gateway.start(0);
    try {
      const callback = 'http://127.0.0.1:9/back?order=7';
      const body = {};
      put(body, profile.request.fields.amount, 5000);
      put(body, profile.request.fields.callbackUrl, callback);
      const call = async (path, payload) => {
        const res = await fetch(gateway.url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
        return { status: res.status, text: await res.text() };
      };
      const started = await call(profile.request.path, body);
      const [payment] = gateway.payments.values();
      assert.equal(started.status, profile.request.success.status);
      assert.ok(started.text.includes(payment.id), 'the request answer must contain the payment id');

      const sent = gateway.callbackRequest(callback, payment.id, true);
      assert.ok(JSON.stringify(sent).includes(payment.id), 'the callback must contain the payment id');
      assert.notEqual(JSON.stringify(sent), JSON.stringify(gateway.callbackRequest(callback, payment.id, false)));

      const verify = async () => {
        const payload = {};
        if (profile.verify.fields.paymentId) put(payload, profile.verify.fields.paymentId, payment.id);
        if (profile.verify.fields.amount) put(payload, profile.verify.fields.amount, 5000);
        const answer = await call(profile.verify.path.replace('{{paymentId}}', payment.id), payload);
        assert.ok(!answer.text.includes('{{'), `unfilled placeholder in ${answer.text}`);
        return answer;
      };
      const unpaid = await verify();
      assert.equal(unpaid.status, profile.verify.notPaid.status);
      payment.state = 'paid';
      const paid = await verify();
      assert.equal(paid.status, profile.verify.success.status);
      assert.notEqual(paid.text, unpaid.text);
      assert.equal((await verify()).status, profile.verify.alreadyVerified.status);
    } finally {
      await gateway.stop();
    }
  });
}
