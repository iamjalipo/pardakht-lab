import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { SetupError, fill, getPath, http as request, sleep } from './util.mjs';

const MAX_BODY = 1024 * 1024;

function pathMatcher(template) {
  const source = template.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{\{paymentId\}\}/g, '(?<paymentId>[^/]+)');
  return new RegExp(`^${source}/?$`);
}

async function readInput(req, url) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error('Body too large');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  const query = Object.fromEntries(url.searchParams);
  if (!text) return query;
  try {
    return { ...query, ...JSON.parse(text) };
  } catch {
    return { ...query, ...Object.fromEntries(new URLSearchParams(text)) };
  }
}

/**
 * A payment gateway that knows the truth about every payment. `payment.state` is what the payer
 * really did; `payment.proofGiven` is whether the app was ever told, by a readable answer, that it is paid.
 */
export class Gateway {
  constructor(profile, { slowMs = 1500 } = {}) {
    this.profile = profile;
    this.slowMs = slowMs;
    this.payments = new Map();
    this.faults = new Map(); // payment id -> verify fault
    this.requestFault = null;
    this.log = [];
    this.routes = [
      ['request', pathMatcher(profile.request.path)],
      ['verify', pathMatcher(profile.verify.path)],
      ...(profile.inquiry ? [['inquiry', pathMatcher(profile.inquiry.path)]] : []),
      ['pay', pathMatcher(profile.payPath)],
    ];
  }

  async start(port = 0) {
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch((error) => {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' });
        res.end(`Pardakht Lab: ${error.message}`);
      });
    });
    await new Promise((resolve, reject) => {
      this.server.once('error', (error) => reject(error.code === 'EADDRINUSE' ? new SetupError(`Port ${port} is already in use. Call start_gateway with another port, or close the program that uses it.`) : error));
      this.server.listen(port, '127.0.0.1', resolve);
    });
    this.url = `http://127.0.0.1:${this.server.address().port}`;
    return this.url;
  }

  async stop() {
    if (!this.server) return;
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
    this.server = null;
  }

  record(entry) {
    this.log.push({ at: new Date().toISOString(), ...entry });
    if (this.log.length > 20_000) this.log.splice(0, 5_000);
  }

  callbackRequest(callbackUrl, paymentId, ok) {
    const { method, params, status, format } = this.profile.callback;
    const values = fill(params, { paymentId, status: ok ? status.ok : status.failed });
    if (method.toUpperCase() === 'POST' && format === 'json') return { url: callbackUrl, method: 'POST', json: values };
    if (method.toUpperCase() === 'POST') return { url: callbackUrl, method: 'POST', form: values };
    const url = new URL(callbackUrl);
    for (const [key, value] of Object.entries(values)) url.searchParams.set(key, value);
    return { url: url.href, method: 'GET' };
  }

  async handle(req, res) {
    const url = new URL(req.url, this.url);
    const [kind, matcher] = this.routes.find(([, re]) => re.test(url.pathname)) || [];
    const input = await readInput(req, url);
    if (!kind) {
      this.record({ kind: 'unknown', method: req.method, path: url.pathname, input });
      return this.send(res, { status: 404, body: { error: `Pardakht Lab has no ${url.pathname}. Known paths: ${this.routes.map(([name]) => (this.profile[name]?.path ?? this.profile.payPath)).join(', ')}` } });
    }
    if (kind === 'request') return this.onRequest(req, res, input);
    const spec = this.profile[kind] || {};
    const id = String(matcher.exec(url.pathname).groups?.paymentId ?? getPath(input, spec.fields?.paymentId) ?? '');
    if (kind === 'pay') return this.onPay(res, id, url);
    if (kind === 'inquiry') return this.onInquiry(res, id, input);
    return this.onVerify(res, id, input);
  }

  async onRequest(req, res, input) {
    const { fields, success } = this.profile.request;
    const fault = this.requestFault;
    const entry = { kind: 'request', input, fault: fault || undefined };
    this.record(entry);
    if (fault === 'slow') await sleep(this.slowMs);
    else if (fault) return this.fail(res, fault);
    const amount = Number(getPath(input, fields.amount));
    const callbackUrl = String(getPath(input, fields.callbackUrl) ?? '');
    if (!Number.isFinite(amount) || amount <= 0 || !callbackUrl) {
      entry.result = 'rejected';
      return this.send(res, { status: 400, body: { error: `Pardakht Lab expected a positive "${fields.amount}" and a "${fields.callbackUrl}"` } });
    }
    const id = `P${randomBytes(12).toString('hex')}`;
    const payment = {
      id, amount, callbackUrl, paidAmount: amount, state: 'pending', settled: false, proofGiven: false, successAnswers: 0,
      orderId: fields.orderId ? getPath(input, fields.orderId) : undefined,
      refId: String(100000 + this.payments.size), createdAt: Date.now(),
    };
    this.payments.set(id, payment);
    this.onPaymentCreated?.(payment);
    entry.paymentId = id;
    return this.send(res, fill(success, this.vars(payment)));
  }

  vars(payment) {
    return {
      paymentId: payment.id, amount: payment.amount, paidAmount: payment.paidAmount, refId: payment.refId,
      state: payment.state, payUrl: this.url + fill(this.profile.payPath, { paymentId: payment.id }),
    };
  }

  onInquiry(res, id, input) {
    const payment = this.payments.get(id);
    const fault = this.faults.get(id);
    this.record({ kind: 'inquiry', paymentId: id, input, fault, result: payment?.state || 'not_found' });
    if (['http500', 'garbage'].includes(fault)) return this.fail(res, fault);
    if (!payment) return this.send(res, this.profile.inquiry.notFound);
    if (payment.state === 'paid') payment.proofGiven = true;
    return this.send(res, fill(this.profile.inquiry.success, this.vars(payment)));
  }

  async onVerify(res, id, input) {
    const { fields, ...answers } = this.profile.verify;
    const payment = this.payments.get(id);
    const fault = this.faults.get(id);
    const entry = { kind: 'verify', paymentId: id, input, fault };
    this.record(entry);
    if (fault === 'http500' || fault === 'garbage') return this.fail(res, fault);
    if (fault === 'temporary') return this.send(res, answers.temporaryError);

    let result;
    if (!payment) result = 'notFound';
    else if (payment.state !== 'paid') result = 'notPaid';
    else if (fields.amount && Number(getPath(input, fields.amount)) !== payment.paidAmount) result = 'amountMismatch';
    else {
      result = payment.settled || fault === 'already' ? 'alreadyVerified' : 'success';
      payment.settled = true;
    }
    entry.result = result;
    if (fault === 'drop') return res.destroy();
    if (fault === 'slow') {
      await sleep(this.slowMs);
      if (res.destroyed) {
        entry.result += ' (the app had stopped waiting)';
        return undefined;
      }
    }
    if (result === 'success' || result === 'alreadyVerified') {
      payment.proofGiven = true;
      payment.successAnswers += 1;
    }
    return this.send(res, fill(answers[result], payment ? this.vars(payment) : {}));
  }

  /** A minimal page so a person can also walk through a payment by hand. */
  async onPay(res, id, url) {
    const payment = this.payments.get(id);
    if (!payment) return this.send(res, { status: 404, body: { error: 'Unknown payment' } });
    const choice = url.searchParams.get('choose');
    if (choice === 'paid' || choice === 'cancelled') {
      if (payment.state === 'pending') payment.state = choice;
      const next = this.callbackRequest(payment.callbackUrl, id, payment.state === 'paid');
      if (next.method === 'GET') {
        res.writeHead(302, { location: next.url });
        return res.end();
      }
      if (next.json) {
        const { status } = await request(next.url, next, 'The callback URL the app gave the gateway');
        return this.html(res, `<p>Callback sent. The app answered HTTP ${status}.</p>`);
      }
      const esc = (text) => String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
      const inputs = Object.entries(next.form).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('');
      return this.html(res, `<form method="post" action="${esc(next.url)}">${inputs}<button>Continue</button></form>`);
    }
    return this.html(res, `<h1>Pardakht Lab</h1><p>Test payment of ${payment.amount} ${this.profile.amountUnit}. No real money moves.</p><p><a href="?choose=paid">Pay</a> · <a href="?choose=cancelled">Cancel</a></p>`);
  }

  html(res, body) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><meta charset="utf-8"><title>Pardakht Lab</title>${body}`);
  }

  fail(res, fault) {
    if (fault === 'drop') return res.destroy();
    if (fault === 'garbage') return this.html(res, '<h1>Bad gateway</h1>');
    return this.send(res, { status: 500, body: { error: 'internal error' } });
  }

  send(res, { status, body }) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  }
}
