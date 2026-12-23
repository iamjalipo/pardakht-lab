import { readField } from './util.mjs';

export const AXES = {
  payment: ['paid', 'failed', 'cancelled', 'expired', 'pending'],
  callback: ['genuine', 'forged', 'duplicate', 'concurrent', 'contradictory', 'late', 'missing', 'with_reconcile', 'early_failure'],
  id: ['correct', 'unknown', 'foreign', 'used'],
  amount: ['exact', 'under', 'over', 'tenfold', 'tenth'],
  verify: ['ok', 'already', 'slow', 'drop', 'http500', 'garbage', 'temporary'],
};

/** Values a customer can put into the checkout request with the browser's developer tools. */
const TAMPERED = { one: 1, zero: 0, negative: -1, fraction: 0.01 };
/** Fields the shop never sends, but may obey when somebody adds them. */
const ADDED = { price: 1, amount: 1, total: 1, discount: 99 };

/** Parts of an id that only appear for gateways that work that way. */
export const EXTRA_AXES = {
  'settle (sixth part, for gateways with a settle step)': ['settle-slow', 'settle-drop', 'settle-http500', 'settle-garbage', 'settle-temporary'],
  'id (for gateways whose verify asks for a receipt number from the callback)': ['foreign_receipt', 'used_receipt', 'foreign_order', 'used_order'],
  'tamper/<field>/<value> (when tamper is configured)': Object.keys(TAMPERED).concat(Object.keys(ADDED).map((name) => `added-${name}`)),
  'callback (for gateways with signed webhooks)': ['webhook_unsigned', 'webhook_wrong_secret', 'webhook_tampered', 'webhook_only', 'return_only', 'processing'],
};

/** These callbacks need the app's reconcile hook. */
export const NEEDS_RECONCILE = ['late', 'missing', 'with_reconcile'];

/** Why a combination cannot happen, or null when it can. */
export function impossible({ payment, callback, id, amount, verify }, profile = {}) {
  if (payment !== 'paid' && amount !== 'exact') return 'no money moved, so there is no paid amount to vary';
  if (payment !== 'paid' && verify === 'already') return 'an unpaid payment cannot be already verified';
  if (callback === 'early_failure' && payment !== 'pending') return 'a failure callback is only early while the payer is still paying';
  if (payment === 'pending' && id === 'correct' && !['forged', 'missing', 'early_failure'].includes(callback)) return 'the payer has not finished, so the gateway has sent no callback';
  if (id !== 'correct') {
    if (payment === 'paid') return 'the order is really paid, so a wrong id proves nothing';
    if (!['forged', 'concurrent'].includes(callback)) return 'a wrong id only arrives in a forged callback';
  }
  if (profile.amountFixed && amount !== 'exact') return 'the payer cannot change the amount at this gateway';
  if (verify === 'already' && profile.verify?.alreadyVerified === null) return 'this gateway has no separate answer for a repeated verify';
  if (verify === 'temporary' && profile.verify?.temporaryError === null) return 'this gateway has no known answer for a temporary error';
  if (payment === 'paid' && callback === 'missing' && profile.verify?.fields?.reference) return 'without a callback the app never learns the receipt number, and the gateway returns the money';
  return null;
}

/** Every scenario that can happen with this gateway, and with the app's checkout request if it is known. */
export function buildScenarios(profile = {}, tamper = null) {
  const list = [];
  const excluded = {};
  const push = (scenario, ...more) => {
    const { payment, callback, id, amount, verify } = scenario;
    list.push({ ...scenario, idKind: id, id: [payment, callback, id, amount, verify, ...more].join('/') });
  };
  for (const fault of ['drop', 'http500', 'garbage', 'slow']) list.push({ id: `start/${fault}`, start: fault });
  if (tamper) {
    for (const field of tamper.fields) for (const [name, value] of Object.entries(TAMPERED)) list.push({ id: `tamper/${field}/${name}`, tamper: { field, value } });
    for (const [field, value] of Object.entries(ADDED)) {
      if (readField(tamper.json ?? tamper.form, field) === undefined) list.push({ id: `tamper/added-${field}`, tamper: { field, value } });
    }
  }
  for (const payment of AXES.payment) {
    for (const id of AXES.id) {
      for (const callback of AXES.callback) {
        for (const amount of AXES.amount) {
          for (const verify of AXES.verify) {
            const scenario = { payment, callback, id, amount, verify };
            const reason = impossible(scenario, profile);
            if (reason) excluded[reason] = (excluded[reason] || 0) + 1;
            else push(scenario);
          }
        }
      }
    }
  }
  const plain = { id: 'correct', amount: 'exact', verify: 'ok' };
  if (profile.settle) {
    for (const callback of ['genuine', 'duplicate', 'concurrent', 'late', 'missing', 'with_reconcile']) {
      if (impossible({ ...plain, payment: 'paid', callback }, profile)) continue;
      for (const settle of ['slow', 'drop', 'http500', 'garbage', ...(profile.settle.temporaryError ? ['temporary'] : [])]) push({ ...plain, payment: 'paid', callback, settle }, `settle-${settle}`);
    }
  }
  if (profile.verify?.fields?.reference) {
    // The order's own payment id with someone else's receipt: the app must notice that they don't belong together.
    // If the gateway doesn't tie a receipt to an order, an unused one buys one order whichever it is sent for: no loss.
    const kinds = profile.verify.fields.orderId ? ['foreign_receipt', 'used_receipt', 'foreign_order', 'used_order'] : ['used_receipt'];
    for (const payment of AXES.payment.slice(1)) for (const callback of ['forged', 'concurrent']) for (const id of kinds) push({ ...plain, payment, callback, id });
  }
  if (profile.webhook) {
    for (const payment of AXES.payment) for (const callback of ['webhook_unsigned', 'webhook_wrong_secret', 'webhook_tampered']) push({ ...plain, payment, callback });
    for (const payment of ['paid', 'failed', 'expired']) for (const callback of ['webhook_only', 'return_only']) push({ ...plain, payment, callback });
    for (const verify of ['ok', 'slow', 'drop', 'http500', 'garbage']) push({ ...plain, payment: 'pending', callback: 'processing', verify });
  }
  return { list, excluded };
}

export function selectScenarios(list, { level = 'full', ids, filter } = {}) {
  let chosen = list;
  if (ids?.length) {
    const wanted = new Set(ids);
    chosen = list.filter((s) => wanted.has(s.id));
    const missing = ids.filter((id) => !chosen.some((s) => s.id === id));
    if (missing.length) throw new Error(`Unknown scenario: ${missing.join(', ')}`);
    return chosen;
  }
  if (filter) chosen = chosen.filter((s) => s.id.includes(filter));
  if (level === 'quick') {
    chosen = chosen.filter((s) => s.start || s.tamper || [s.callback !== 'genuine', s.idKind !== 'correct', s.amount !== 'exact', s.verify !== 'ok', s.settle].filter(Boolean).length <= (s.idKind === 'correct' ? 1 : 2));
  }
  return chosen;
}
