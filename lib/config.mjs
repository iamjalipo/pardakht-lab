import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SetupError, assertLocal, readField } from './util.mjs';

const PROFILES = fileURLToPath(new URL('../profiles/', import.meta.url));

/** Gateways that ship with the lab and can be chosen by name. */
export const bundledProfiles = () => fs.readdirSync(PROFILES).filter((file) => file.endsWith('.json')).map((file) => file.slice(0, -5));

bundledProfiles.folder = PROFILES;

/** The built-in gateway. A profile only needs the sections that differ from it. */
export const GENERIC_PROFILE = {
  name: 'generic',
  amountUnit: 'toman',
  request: {
    path: '/request',
    fields: { amount: 'amount', callbackUrl: 'callback_url', orderId: 'order_id' },
    success: { status: 200, body: { ok: true, payment_id: '{{paymentId}}', pay_url: '{{payUrl}}' } },
  },
  payPath: '/pay/{{paymentId}}',
  callback: {
    method: 'GET',
    params: { payment_id: '{{paymentId}}', status: '{{status}}' },
    status: { ok: 'OK', failed: 'NOK' },
  },
  verify: {
    path: '/verify',
    fields: { paymentId: 'payment_id', amount: 'amount' },
    success: { status: 200, body: { ok: true, status: 'paid', payment_id: '{{paymentId}}', amount: '{{paidAmount}}', ref_id: '{{refId}}' } },
    alreadyVerified: { status: 200, body: { ok: true, status: 'already_verified', payment_id: '{{paymentId}}', amount: '{{paidAmount}}', ref_id: '{{refId}}' } },
    notPaid: { status: 200, body: { ok: false, status: '{{state}}' } },
    amountMismatch: { status: 200, body: { ok: false, status: 'amount_mismatch' } },
    notFound: { status: 404, body: { ok: false, status: 'not_found' } },
    temporaryError: { status: 200, body: { ok: false, status: 'temporary_error' } },
  },
  // Read-only status lookup. It never settles a payment.
  inquiry: {
    path: '/inquiry',
    fields: { paymentId: 'payment_id' },
    success: { status: 200, body: { ok: true, status: '{{state}}', payment_id: '{{paymentId}}', amount: '{{paidAmount}}' } },
    notFound: { status: 404, body: { ok: false, status: 'not_found' } },
  },
};

export const EXAMPLE_CONFIG = {
  baseUrl: 'http://127.0.0.1:8000',
  createOrder: { method: 'POST', url: '/test/orders', json: { price: 120000 }, orderId: { path: 'id' }, amount: { path: 'price' }, amountUnit: 'toman' },
  readStatus: { url: '/test/orders/{{orderId}}', path: 'status', paid: ['paid'], rejected: ['failed', 'cancelled'], pending: ['pending'], appliedCount: { path: 'times_applied' } },
  reconcile: { method: 'POST', url: '/test/orders/{{orderId}}/reconcile' },
  gateway: { profile: 'generic' },
};

/** Sections a profile may change in part. */
const SECTIONS = ['request', 'callback', 'verify', 'settle', 'reverse', 'inquiry', 'webhook'];

function mergeProfile(custom, depth = 0) {
  if (depth > 3) throw new SetupError('Too many profiles extend each other');
  let base = GENERIC_PROFILE;
  if (custom.extends && custom.extends !== 'generic') {
    if (!bundledProfiles().includes(custom.extends)) throw new SetupError(`"extends" must name a gateway that ships with the lab: ${bundledProfiles().join(', ')}`);
    base = mergeProfile(readJson(`${PROFILES}${custom.extends}.json`), depth + 1);
  }
  const merged = { ...base, ...custom };
  for (const section of SECTIONS) {
    if (!custom[section] || typeof custom[section] !== 'object') continue;
    merged[section] = { ...base[section], ...custom[section] };
    // In SOAP every operation shares one address.
    if (merged.soap && merged[section].operation && !custom[section].path) delete merged[section].path;
  }
  return merged;
}

/** Amounts are only comparable inside one currency: Toman and Rial, or major and minor (dollars and cents). */
export const UNITS = { toman: ['iran', 1], rial: ['iran', 10], major: ['decimal', 1], minor: ['decimal', 100] };

export function normalizeConfig(raw, cwd = process.cwd()) {
  const problems = [];
  const config = { settleMs: 0, slowMs: 1500, parallel: 4, ...raw, cwd };
  if (config.baseUrl) assertLocal(config.baseUrl, 'baseUrl');
  if (!config.createOrder) problems.push('createOrder is missing: how does the lab start a new unpaid order?');
  const status = config.readStatus;
  if (!status) problems.push('readStatus is missing: how does the lab read what the app decided about an order?');
  else {
    if (!status.path && !status.match) problems.push('readStatus needs "path" (JSON) or "match" (regex)');
    for (const key of ['paid', 'rejected', 'pending']) {
      if (!Array.isArray(status[key]) || !status[key].length) problems.push(`readStatus.${key} must list the app's values for that state`);
    }
  }
  for (const [key, max] of [['settleMs', 30_000], ['slowMs', 60_000], ['parallel', 16]]) {
    if (!Number.isInteger(config[key]) || config[key] < (key === 'parallel' ? 1 : 0) || config[key] > max) problems.push(`${key} must be a whole number up to ${max}`);
  }
  if (config.createOrder?.amountUnit && !UNITS[config.createOrder.amountUnit]) problems.push(`createOrder.amountUnit must be one of: ${Object.keys(UNITS).join(', ')}`);
  for (const [name, rule] of [['createOrder.orderId', config.createOrder?.orderId], ['createOrder.amount', config.createOrder?.amount], ['readStatus', status], ['readStatus.appliedCount', status?.appliedCount]]) {
    if (!rule) continue;
    if (typeof rule !== 'object' || (!rule.path && !rule.match)) {
      if (rule !== status) problems.push(`${name} must be {"path": "a.b"} or {"match": "regex(group)"}`);
      continue;
    }
    try {
      if (rule.match) new RegExp(rule.match);
    } catch (error) {
      problems.push(`${name}.match: ${error.message}`);
    }
  }
  if (config.tamper) {
    // Without its own request, the attacks use createOrder.
    config.tamper = { ...config.createOrder, ...config.tamper };
    const { tamper } = config;
    const body = tamper.json ?? tamper.form;
    if (tamper.command || !body || typeof body !== 'object') problems.push('tamper needs the checkout request a browser sends: "url" and "json" or "form"');
    else if (!Array.isArray(tamper.fields) || !tamper.fields.length) problems.push('tamper.fields must list the fields a customer could change, for example ["price", "items.0.quantity"]');
    else for (const field of tamper.fields) if (readField(body, field) === undefined) problems.push(`tamper.fields: "${field}" is not in the request`);
  }
  if (problems.length) throw new SetupError(`Configuration problems:\n- ${problems.join('\n- ')}`);

  const chosen = config.gateway?.profile ?? 'generic';
  if (typeof chosen === 'object') config.profile = mergeProfile(chosen);
  else if (chosen === 'generic') config.profile = GENERIC_PROFILE;
  else if (bundledProfiles().includes(chosen)) config.profile = mergeProfile({ extends: chosen, name: chosen });
  else if (!chosen.endsWith('.json')) throw new SetupError(`Unknown gateway profile "${chosen}". Use generic, ${bundledProfiles().join(', ')}, or the path of a JSON file in the project.`);
  else config.profile = mergeProfile(readJson(insideProject(chosen, cwd)));
  const { profile } = config;
  if (!UNITS[profile.amountUnit]) throw new SetupError(`profile.amountUnit must be one of: ${Object.keys(UNITS).join(', ')}`);
  const unit = config.createOrder.amountUnit ?? (UNITS[profile.amountUnit][0] === 'iran' ? 'toman' : 'minor');
  if (UNITS[unit][0] !== UNITS[profile.amountUnit][0]) throw new SetupError(`createOrder.amountUnit "${unit}" can't be compared with the gateway's "${profile.amountUnit}"`);
  config.amountScale = UNITS[profile.amountUnit][1] / UNITS[unit][1];
  config.webhookSecret = config.gateway?.webhookSecret;
  if (profile.webhook) {
    const { webhookUrl } = config.gateway ?? {};
    if (!webhookUrl || !URL.canParse(webhookUrl, config.baseUrl)) throw new SetupError(`${profile.name} sends webhooks: set gateway.webhookUrl to the app's webhook address, for example "/webhooks/payment"`);
    config.webhookUrl = assertLocal(new URL(webhookUrl, config.baseUrl).href, 'gateway.webhookUrl').href;
  }
  return config;
}

function insideProject(file, cwd) {
  const full = path.resolve(cwd, file);
  const relative = path.relative(cwd, full);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new SetupError(`${file} is outside the project folder`);
  return full;
}

function readJson(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    throw new SetupError(`Cannot read ${file}. Call config_help for the format. If this is not the project folder, set PARDAKHT_LAB_DIR to it.`);
  }
  try {
    return JSON.parse(text.replace(/^\ufeff/, ''));
  } catch (error) {
    throw new SetupError(`${file} is not valid JSON: ${error.message}`);
  }
}

/** Clients that don't start the server inside the project can name the folder in PARDAKHT_LAB_DIR. */
export function loadConfig(file = 'pardakht-lab.json', cwd = path.resolve(process.env.PARDAKHT_LAB_DIR || '.')) {
  return normalizeConfig(readJson(insideProject(file, cwd)), cwd);
}
