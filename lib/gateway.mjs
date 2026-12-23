import http from 'node:http';
import { randomBytes, randomInt } from 'node:crypto';
import { SetupError, fill, getPath, http as request, sleep } from './util.mjs';
import { escapeXml, parseRequest, renderAnswer, renderWsdl, signWebhook } from './wire.mjs';

const MAX_BODY = 1024 * 1024;
/** Calls the app may make about a payment. `pay` is the payer's page. */
const PAID = ['paid', 'verified', 'settled', 'paid_later'];
const CALLS = ['request', 'verify', 'settle', 'reverse', 'inquiry'];

function pathMatcher(template) {
  const source = template.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{\{paymentId\}\}/g, '(?<paymentId>[^/]+)');
  return new RegExp(`^${source}/?$`);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error('Body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Where a payment is now: what the payer did, and then what the app has done with it. */
export function phase(payment) {
  if (payment.reversed) return 'reversed';
  if (payment.state !== 'paid') return payment.processing ? 'processing' : payment.state;
  if (payment.settled) return 'settled';
  return payment.verified ? 'verified' : 'paid';
}

/**
 * A payment gateway that knows the truth about every payment. `payment.state` is what the payer
 * really did; `payment.proofGiven` is whether the app was ever told, in a way it can trust, that it is paid.
 */
export class Gateway {
  constructor(profile, { slowMs = 1500, webhookUrl, webhookSecret = 'whsec_pardakht_lab' } = {}) {
    this.profile = profile;
    this.slowMs = slowMs;
    this.webhookUrl = webhookUrl;
    this.webhookSecret = webhookSecret;
    this.payments = new Map();
    this.references = new Map(); // second id, known only after the payer has paid -> payment
    this.faults = new Map(); // payment id or reference -> { call: 'verify' | 'settle', kind }
    this.requestFault = null;
    this.log = [];
    const { soap } = profile;
    this.routes = [
      ...CALLS.filter((kind) => profile[kind]).map((kind) => ({
        kind, spec: profile[kind], operation: profile[kind].operation, method: profile[kind].method,
        re: pathMatcher(profile[kind].path ?? soap?.path ?? ''),
      })),
      ...(profile.extra || []).map((spec) => ({ kind: 'extra', spec, operation: spec.operation, method: spec.method, re: pathMatcher(spec.path ?? soap?.path ?? '') })),
      { kind: 'pay', spec: { fields: { paymentId: profile.payField } }, re: pathMatcher(profile.payPath) },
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

  newId(format, taken) {
    for (;;) {
      const id = format === 'number' ? String(randomInt(1_000_000_000, 2_000_000_000)) : `P${randomBytes(12).toString('hex')}`;
      if (!taken.has(id)) return id;
    }
  }

  /** The second id some gateways create when the payer has paid, and that verify asks for. */
  referenceOf(payment) {
    if (payment.state !== 'paid') return '';
    if (!payment.reference) {
      payment.reference = this.newId(this.profile.referenceFormat, this.references);
      this.references.set(payment.reference, payment);
    }
    return payment.reference;
  }

  /** The callback of `payment`, or a forged one: `overrides` replaces the values an attacker would change. */
  callbackRequest(payment, ok, overrides = {}) {
    const { method = 'GET', params = {}, failedParams = {}, status = {}, format, replace = {} } = this.profile.callback;
    const vars = {
      paymentId: payment.id, orderId: payment.orderId ?? '', amount: payment.amount, reference: ok ? this.referenceOf(payment) : '',
      status: ok ? status.ok : status.failed, ...overrides,
    };
    let address = ok ? payment.callbackUrl : payment.cancelUrl || payment.callbackUrl;
    for (const [from, to] of Object.entries(replace)) address = address.replaceAll(from, encodeURIComponent(fill(to, vars)));
    const values = fill(ok ? params : { ...params, ...failedParams }, vars);
    if (method.toUpperCase() === 'POST') return { url: address, method: 'POST', ...(format === 'json' ? { json: values } : { form: values }) };
    const url = new URL(address);
    for (const [key, value] of Object.entries(values)) url.searchParams.set(key, value);
    return { url: url.href, method: 'GET' };
  }

  /**
   * The webhook the gateway sends when a payment is in state `as`, or null when it sends none.
   * `forgery` breaks the signature: missing, wrong (another secret) or tampered (another event's signature).
   */
  webhookRequest(payment, as, { forgery, eventId = `evt_${randomBytes(12).toString('hex')}` } = {}) {
    const { webhook } = this.profile;
    const vars = { ...this.vars(payment, as), eventId };
    if (!webhook || vars.event === undefined) return null;
    const text = JSON.stringify(fill(webhook.body, vars));
    const { signature } = webhook;
    const headers = { 'content-type': 'application/json' };
    if (forgery !== 'missing') {
      const signedText = forgery === 'tampered' ? text.replace(payment.id, 'another_payment') : text;
      headers[signature.header] = signWebhook(signature, forgery === 'wrong' ? 'not-the-secret' : this.webhookSecret, signedText);
    }
    return { url: this.webhookUrl, method: 'POST', headers, body: text };
  }

  async handle(req, res) {
    const url = new URL(req.url, this.url);
    const { profile } = this;
    const at = this.routes.filter(({ re }) => re.test(url.pathname));
    if (profile.soap && req.method === 'GET' && url.pathname === profile.soap.path) return this.write(res, 200, { 'content-type': 'text/xml; charset=utf-8' }, renderWsdl(profile.soap, this.url + profile.soap.path));
    const { input, operation } = parseRequest(await readBody(req), url.searchParams);
    const route = at.find((r) => (!r.operation || r.operation === operation) && (!r.method || r.method === req.method));
    if (!route) {
      this.record({ kind: 'unknown', method: req.method, path: url.pathname, operation, input });
      const known = this.routes.map((r) => [r.method, r.spec.path ?? (r.kind === 'pay' ? profile.payPath : profile.soap?.path), r.operation].filter(Boolean).join(' '));
      return this.send(res, { status: 404, body: { error: `Pardakht Lab has no ${req.method} ${url.pathname}${operation ? ` ${operation}` : ''}. Known: ${known.join(', ')}` } });
    }
    const { kind, spec } = route;
    if (kind === 'extra') {
      this.record({ kind: 'extra', path: url.pathname, operation });
      return this.send(res, fill(spec.answer, {}), operation);
    }
    if (kind === 'request') return this.onRequest(res, input, operation);
    const fields = spec.fields || {};
    const id = route.re.exec(url.pathname).groups?.paymentId ?? getPath(input, fields.paymentId);
    const key = String((fields.reference ? getPath(input, fields.reference) : id) ?? '');
    let payment = fields.reference ? this.references.get(key) : this.payments.get(key);
    // A reference only belongs to the order it was paid for.
    if (payment && fields.reference && fields.orderId && String(getPath(input, fields.orderId)) !== String(payment.orderId)) payment = undefined;
    if (kind === 'pay') return this.onPay(res, String(id ?? ''), url);
    return this.onCall(res, { kind, spec, key, payment, input, operation });
  }

  async onRequest(res, input, operation) {
    const { fields, success } = this.profile.request;
    const fault = this.requestFault;
    const entry = { kind: 'request', input, fault: fault || undefined };
    this.record(entry);
    if (fault === 'slow') await sleep(this.slowMs);
    else if (fault) return this.fail(res, fault);
    const amount = Number(getPath(input, fields.amount));
    this.onAmount?.(amount);
    const callbackUrl = String(getPath(input, fields.callbackUrl) ?? '');
    if (!Number.isFinite(amount) || amount <= 0 || !URL.canParse(callbackUrl)) {
      entry.result = 'rejected';
      return this.send(res, { status: 400, body: { error: `Pardakht Lab expected a positive "${fields.amount}" and a full address in "${fields.callbackUrl}"` } });
    }
    const id = this.newId(this.profile.idFormat, this.payments);
    const payment = {
      id, amount, callbackUrl, cancelUrl: fields.cancelUrl ? getPath(input, fields.cancelUrl) : undefined,
      paidAmount: amount, state: 'pending', verified: false, settled: false, reversed: false, proofGiven: false,
      orderId: fields.orderId ? getPath(input, fields.orderId) : undefined,
      refId: String(100000 + this.payments.size), createdAt: Date.now(),
    };
    this.payments.set(id, payment);
    this.onPaymentCreated?.(payment);
    entry.paymentId = id;
    return this.send(res, fill(success, this.vars(payment)), operation);
  }

  /** `words` in a profile translate the lab's states into the gateway's own. */
  vars(payment, as = phase(payment)) {
    const words = {};
    for (const [name, map] of Object.entries(this.profile.words || {})) {
      const paid = PAID.includes(as) ? map.paid : undefined;
      words[name] = map[as] ?? paid ?? map.default;
    }
    return {
      state: PAID.includes(as) ? 'paid' : as, paymentId: this.profile.idFormat === 'number' ? Number(payment.id) : payment.id, amount: payment.amount, paidAmount: payment.paidAmount, refId: payment.refId,
      orderId: payment.orderId ?? '', reference: this.referenceOf(payment),
      payUrl: `${this.url}${fill(this.profile.payPath, { paymentId: payment.id })}${this.profile.payField ? `?${this.profile.payField}=${payment.id}` : ''}`,
      now: Math.floor(Date.now() / 1000), ...words,
    };
  }

  /** What the gateway answers, and what the call changes. */
  decide(kind, spec, payment, input, fault) {
    if (!payment) return 'notFound';
    const now = phase(payment);
    if (kind === 'inquiry') return 'success';
    if (kind === 'reverse') {
      if (!PAID.includes(now)) return 'notPaid';
      payment.reversed = true;
      return 'success';
    }
    if (!PAID.includes(now)) return 'notPaid';
    if (kind === 'verify') {
      if (spec.fields?.amount && Number(getPath(input, spec.fields.amount)) !== payment.paidAmount) return 'amountMismatch';
      const again = payment.verified || fault === 'already';
      payment.verified = true;
      return again && spec.alreadyVerified ? 'alreadyVerified' : 'success';
    }
    if (!payment.verified) return 'notVerified';
    const again = payment.settled || fault === 'already';
    payment.settled = true;
    return again && spec.alreadySettled ? 'alreadySettled' : 'success';
  }

  async onCall(res, { kind, spec, key, payment, input, operation }) {
    const set = this.faults.get(payment?.id ?? key) ?? this.faults.get(key);
    // An inquiry fails together with verify when the gateway itself is broken.
    const fault = set && (set.call === kind || (kind === 'inquiry' && ['http500', 'garbage'].includes(set.kind))) ? set.kind : undefined;
    const entry = { kind, paymentId: payment?.id ?? key, input, fault };
    this.record(entry);
    if (fault === 'http500' || fault === 'garbage') return this.fail(res, fault);
    if (fault === 'temporary') return this.send(res, spec.temporaryError, operation);

    const result = this.decide(kind, spec, payment, input, fault);
    entry.result = result;
    if (fault === 'drop') return res.destroy();
    if (fault === 'slow') {
      await sleep(this.slowMs);
      if (res.destroyed) {
        entry.result += ' (the app had stopped waiting)';
        return undefined;
      }
    }
    // Some gateways only show in a status lookup that a payment was verified, not that it was paid.
    const told = payment && PAID.includes(phase(payment)) && !(spec.onlyVerified && !payment.verified);
    if (told && ['verify', 'inquiry', 'settle'].includes(kind) && ['success', 'alreadyVerified', 'alreadySettled'].includes(result)) payment.proofGiven = true;
    const answer = spec[result] ?? (result === 'notVerified' ? spec.notPaid : undefined) ?? { status: 400, body: { error: result } };
    return this.send(res, fill(answer, payment ? this.vars(payment) : { paymentId: key }), operation);
  }

  /** A minimal page so a person can also walk through a payment by hand. */
  async onPay(res, id, url) {
    const payment = this.payments.get(id);
    if (!payment) return this.send(res, { status: 404, body: { error: 'Unknown payment' } });
    const choice = url.searchParams.get('choose');
    if (choice === 'paid' || choice === 'cancelled') {
      if (payment.state === 'pending') payment.state = choice;
      const event = this.webhookRequest(payment, phase(payment));
      if (event) await request(event.url, event, 'webhookUrl');
      const next = this.callbackRequest(payment, payment.state === 'paid');
      if (payment.state === 'paid' && event) payment.proofGiven = true;
      if (next.method === 'GET') return this.write(res, 302, { location: next.url }, '');
      if (next.json) {
        const { status } = await request(next.url, next, 'The callback URL the app gave the gateway');
        return this.html(res, `<p>Callback sent. The app answered HTTP ${status}.</p>`);
      }
      const inputs = Object.entries(next.form).map(([k, v]) => `<input type="hidden" name="${escapeXml(k)}" value="${escapeXml(v)}">`).join('');
      return this.html(res, `<form method="post" action="${escapeXml(next.url)}">${inputs}<button>Continue</button></form>`);
    }
    const field = this.profile.payField ? `&amp;${escapeXml(this.profile.payField)}=${escapeXml(id)}` : '';
    return this.html(res, `<h1>Pardakht Lab</h1><p>Test payment of ${payment.amount} ${this.profile.amountUnit}. No real money moves.</p><p><a href="?choose=paid${field}">Pay</a> · <a href="?choose=cancelled${field}">Cancel</a></p>`);
  }

  html(res, body) {
    return this.write(res, 200, { 'content-type': 'text/html; charset=utf-8' }, `<!doctype html><meta charset="utf-8"><title>Pardakht Lab</title>${body}`);
  }

  fail(res, fault) {
    if (fault === 'drop') return res.destroy();
    if (fault === 'garbage') return this.html(res, '<h1>Bad gateway</h1>');
    return this.send(res, { status: 500, body: { error: 'internal error' } });
  }

  send(res, answer, operation) {
    const { headers, text } = renderAnswer(answer, { soap: this.profile.soap, operation });
    return this.write(res, answer.status, headers, text);
  }

  write(res, status, headers, text) {
    res.writeHead(status, headers);
    res.end(text);
  }
}
