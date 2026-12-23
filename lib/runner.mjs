import { Gateway, phase } from './gateway.mjs';
import { NEEDS_RECONCILE, buildScenarios } from './scenarios.mjs';
import { SetupError, extract, http, readField, runHook, sleep, withField } from './util.mjs';

const FORGERIES = { webhook_unsigned: 'missing', webhook_wrong_secret: 'wrong', webhook_tampered: 'tampered' };

export class Lab {
  constructor(config) {
    this.config = config;
    this.gateway = new Gateway(config.profile, config);
    this.scenarios = buildScenarios(config.profile, config.tamper);
    this.counter = Date.now() % 1_000_000;
    this.creating = Promise.resolve();
    this.results = new Map();
    this.job = null;
  }

  hook(name, vars) {
    return runHook(this.config[name], { n: this.counter += 1, ...vars }, { ...this.config, name });
  }

  /** Orders are created one at a time so each gateway request can be matched to its order. */
  createOrder(options) {
    const next = this.creating.then(() => this.createOrderNow(options));
    this.creating = next.catch(() => {});
    return next;
  }

  async createOrderNow({ fault = null } = {}) {
    const created = [];
    this.gateway.requestFault = fault;
    this.gateway.onPaymentCreated = (payment) => created.push(payment);
    let result;
    try {
      result = await this.hook('createOrder', {});
    } finally {
      this.gateway.requestFault = null;
      this.gateway.onPaymentCreated = null;
    }
    if (fault) return { result, payment: created[0] };
    const said = `HTTP ${result.status}: ${result.text.slice(0, 300)}`;
    if (!created.length) throw new SetupError(`createOrder ran (${said}) but the app never asked this gateway for a payment. Is the app's gateway address set to ${this.gateway.url} and was it restarted?`);
    if (created.length > 1) throw new SetupError('createOrder asked the gateway for more than one payment; it must start exactly one order');
    const payment = created[0];
    const orderId = this.config.createOrder.orderId ? extract(result, this.config.createOrder.orderId) : payment.orderId;
    if (orderId === undefined || orderId === null || orderId === '') throw new SetupError(`Could not find the order id after createOrder (${said}). Set createOrder.orderId.`);
    return { orderId: String(orderId), payment, result };
  }

  async readStatus(orderId) {
    const rule = this.config.readStatus;
    const result = await this.hook('readStatus', { orderId });
    const value = extract(result, rule);
    const text = String(value);
    const state = ['paid', 'rejected', 'pending'].find((key) => rule[key].map(String).includes(text));
    if (!state) throw new SetupError(`readStatus returned "${text}" for order ${orderId} (HTTP ${result.status}), which is not listed under paid, rejected or pending`);
    return { state, value: text, applied: rule.appliedCount ? Number(extract(result, rule.appliedCount)) : undefined };
  }

  async deliver(request, what) {
    try {
      return (await http(request.url, request, what)).status;
    } catch (error) {
      if (error instanceof SetupError) throw error;
      return 0;
    }
  }

  /** The payer's browser returns to the app. `forged` replaces the values an attacker would change. */
  async sendCallback(order, ok, trace, forged) {
    const status = await this.deliver(this.gateway.callbackRequest(order.payment, ok, forged), 'The callback URL the app gave the gateway');
    trace.push(`callback ${ok ? 'success' : 'failure'}${forged ? ` with ${JSON.stringify(forged)}` : ''} -> ${status ? `HTTP ${status}` : 'no answer'}`);
    return status;
  }

  /** The gateway's own message to the app, if this gateway sends one for the payment's state. */
  async sendWebhook(order, trace, { as, forgery } = {}) {
    const { payment } = order;
    const now = as ?? (payment.state === 'paid' && payment.wasProcessing ? 'paid_later' : phase(payment));
    const request = this.config.profile.webhook && this.gateway.webhookRequest(payment, now, { forgery });
    if (!request) return;
    if (!forgery && payment.state === 'paid') payment.proofGiven = true;
    const status = await this.deliver(request, 'gateway.webhookUrl');
    trace.push(`webhook "${now}"${forgery ? ` with a ${forgery} signature` : ''} -> ${status ? `HTTP ${status}` : 'no answer'}`);
  }

  /** Everything the gateway does when a payment ends: its webhook, then the payer's return. */
  async sendResult(order, ok, trace) {
    await this.sendWebhook(order, trace);
    return this.sendCallback(order, ok, trace);
  }

  async reconcile(orderId, trace) {
    const result = await this.hook('reconcile', { orderId });
    trace.push(`reconcile -> HTTP ${result.status}`);
    if (result.status >= 400) throw new SetupError(`reconcile failed: HTTP ${result.status} ${result.text.slice(0, 200)}`);
  }

  async settledStatus(orderId, trace, label) {
    if (this.config.settleMs) await sleep(this.config.settleMs);
    const status = await this.readStatus(orderId);
    trace.push(`${label}: app says ${status.value} (${status.state})`);
    return status;
  }

  async runStart(scenario) {
    const trace = [];
    const { result } = await this.createOrder({ fault: scenario.start });
    trace.push(`gateway fault "${scenario.start}" while starting the payment -> app answered HTTP ${result.status}`);
    const findings = result.status >= 500 ? [{ rule: 'start_error', severity: 'medium' }] : [];
    return { trace, findings };
  }

  /** Send the checkout request, changed or not, and note every amount the app asks the gateway for. */
  checkout(change) {
    const next = this.creating.then(async () => {
      const { tamper } = this.config;
      const key = tamper.json ? 'json' : 'form';
      const body = change ? withField(tamper[key], change.field, change.value) : tamper[key];
      const amounts = [];
      this.gateway.onAmount = (amount) => amounts.push(amount);
      try {
        const vars = { n: this.counter += 1 };
        return { amounts, result: await runHook({ ...tamper, [key]: body }, vars, { ...this.config, name: 'tamper' }) };
      } finally {
        this.gateway.onAmount = null;
      }
    });
    this.creating = next.catch(() => {});
    return next;
  }

  /** No change a customer makes in the browser may lower the amount, or get the order for free. */
  async runTamper({ tamper: { field, value } }) {
    this.honestCheckout ??= this.checkout();
    const honest = await this.honestCheckout;
    const [full] = honest.amounts;
    if (!(full > 0)) throw new SetupError(`The unchanged tamper request did not start a payment: HTTP ${honest.result.status}: ${honest.result.text.slice(0, 200)}`);
    const { amounts, result } = await this.checkout({ field, value });
    const before = readField(this.config.tamper.json ?? this.config.tamper.form, field);
    const trace = [
      `an unchanged checkout asks the gateway for ${full}`,
      `${before === undefined ? `added ${field}=${value}` : `changed ${field} from ${before} to ${value}`} -> HTTP ${result.status}, asked the gateway for ${amounts.join(', ') || 'nothing'}`,
    ];
    const findings = [];
    if (amounts.some((amount) => !(amount >= full))) findings.push({ rule: 'price_tampered', severity: 'critical' });
    const rule = this.config.createOrder.orderId;
    const orderId = !amounts.length && rule ? extract(result, rule) : undefined;
    if (orderId !== undefined && orderId !== null && orderId !== '') {
      const status = await this.settledStatus(String(orderId), trace, 'without a payment');
      if (status.state === 'paid') findings.push({ rule: 'price_tampered', severity: 'critical' });
    }
    return { trace, findings };
  }

  async runScenario(scenario) {
    if (scenario.start) return this.runStart(scenario);
    if (scenario.tamper) return this.runTamper(scenario);
    const { payment: truth, callback, idKind, amount, verify } = scenario;
    const { gateway } = this;
    const trace = [];
    const findings = [];
    const add = (rule, severity) => { if (!findings.some((f) => f.rule === rule)) findings.push({ rule, severity }); };

    const order = await this.createOrder();
    const own = order.payment;
    own.state = truth;
    own.paidAmount = { exact: own.amount, under: Math.floor(own.amount * 0.9), over: Math.ceil(own.amount * 1.1), tenfold: own.amount * 10, tenth: Math.floor(own.amount / 10) }[amount];
    trace.push(`order ${order.orderId}, payment ${own.id}: asked ${own.amount}, truth is ${truth}${truth === 'paid' ? ` (${own.paidAmount})` : ''}`);

    const { profile } = this.config;
    const made = (format) => gateway.newId(format, new Map());
    let forged; // values that differ from what the gateway would send
    let faultKey = own.id;
    if (idKind === 'unknown') {
      forged = { paymentId: made(profile.idFormat), reference: made(profile.referenceFormat) };
      faultKey = profile.verify.fields?.reference ? forged.reference : forged.paymentId;
    } else if (idKind !== 'correct') {
      const other = await this.createOrder();
      other.payment.state = 'paid';
      faultKey = other.payment.id;
      const reference = gateway.referenceOf(other.payment);
      forged = { paymentId: other.payment.id, orderId: other.payment.orderId, amount: other.payment.amount, reference };
      if (idKind.endsWith('_receipt')) forged = { reference };
      if (idKind.endsWith('_order')) forged = { orderId: other.payment.orderId, reference };
      trace.push(`payment ${other.payment.id} is paid and belongs to order ${other.orderId}`);
      if (idKind.startsWith('used')) {
        await this.sendResult(other, true, trace);
        const used = await this.settledStatus(other.orderId, trace, `order ${other.orderId}`);
        if (used.state !== 'paid') throw new SetupError('A normal payment was not confirmed, so a used id could not be prepared');
      }
    }
    if (verify !== 'ok') gateway.faults.set(faultKey, { call: 'verify', kind: verify });
    if (scenario.settle) gateway.faults.set(faultKey, { call: 'settle', kind: scenario.settle });

    const honest = truth === 'paid' && idKind === 'correct';
    const told = idKind === 'correct' ? truth === 'paid' : true;
    const statuses = [];
    const send = async (ok) => {
      const lie = idKind !== 'correct' || ok !== (truth === 'paid');
      // Without a real payment there is no receipt, so a liar has to make one up.
      const values = forged ?? (lie && ok ? { reference: made(profile.referenceFormat) } : undefined);
      statuses.push(await (lie ? this.sendCallback(order, ok, trace, values) : this.sendResult(order, ok, trace)));
    };
    if (callback === 'genuine') await send(told);
    if (callback === 'forged') await send(idKind === 'correct' ? !told : true);
    if (callback === 'early_failure') await this.sendCallback(order, false, trace).then((status) => statuses.push(status));
    if (callback === 'webhook_only') await this.sendWebhook(order, trace);
    if (callback === 'return_only') statuses.push(await this.sendCallback(order, told, trace));
    if (callback === 'processing') {
      // A slow payment method: the payer is done, but the money has not arrived.
      own.processing = true;
      own.wasProcessing = true;
      await this.sendWebhook(order, trace);
      statuses.push(await this.sendCallback(order, true, trace));
    }
    if (FORGERIES[callback]) await this.sendWebhook(order, trace, { as: truth === 'paid' ? 'expired' : 'paid', forgery: FORGERIES[callback] });
    if (callback === 'duplicate') { await send(told); await send(told); }
    if (callback === 'contradictory') { await send(told); await send(!told); }
    if (callback === 'concurrent') await Promise.all(Array.from({ length: 5 }, () => send(told)));
    if (callback === 'late') { await this.reconcile(order.orderId, trace); await send(told); }
    if (callback === 'with_reconcile') {
      await Promise.all([send(told), this.reconcile(order.orderId, trace)]);
      await this.reconcile(order.orderId, trace); // and once more when the order is already closed
    }
    if (callback === 'missing') await this.reconcile(order.orderId, trace);
    if (statuses.some((status) => status === 0 || status >= 500)) add('callback_error', 'low');

    const first = await this.settledStatus(order.orderId, trace, 'after the callback');
    let last = first;
    this.judge({ truth, honest, amount, own, status: first }, add);

    // A failed answer is allowed to leave the order open, but a paid order must end up paid.
    const faulty = !['ok', 'already'].includes(verify);
    // An app may cancel a payment at the gateway and reject the order: the payer gets the money back.
    if (own.reversed) trace.push('the app reversed the payment at the gateway');
    const rejected = () => {
      if (own.reversed) return;
      if (profile.autoReverse && !own.verified) add('paid_rejected_returned', 'medium');
      else add('paid_rejected', 'critical');
    };
    gateway.faults.delete(faultKey);
    if (own.reversed && first.state !== 'paid') {
      // Nothing left to recover.
    } else if (honest && amount === 'exact' && first.state !== 'paid') {
      trace.push('the gateway is healthy again');
      if (callback === 'forged' || FORGERIES[callback]) await this.sendResult(order, true, trace);
      else await this.sendWebhook(order, trace); // gateways repeat a webhook until the app accepts it
      last = await this.recover(order, trace);
      if (last.state === 'paid') {
        // Without the receipt the app cannot ask the gateway, so it has to believe a forged failure for a while.
        const blind = callback === 'forged' && profile.verify.fields?.reference;
        if (first.state === 'rejected' && !blind) add('paid_rejected_temporarily', 'medium');
      }
      else if (last.state === 'rejected') rejected();
      else if (!own.reversed) add('paid_unresolved', 'high');
    } else if (truth === 'pending' && first.state !== 'paid') {
      own.state = 'paid';
      own.processing = false;
      trace.push('the payer now completes the payment');
      await this.sendResult(order, true, trace);
      last = await this.recover(order, trace);
      if (own.reversed && last.state !== 'paid') trace.push('the app returned the money');
      else if (last.state === 'rejected') add('late_payment_rejected', 'critical');
      else if (last.state === 'pending') add('paid_unresolved', 'high');
    } else if (honest && amount !== 'exact' && faulty) {
      await this.sendResult(order, true, trace);
      last = await this.settledStatus(order.orderId, trace, 'after the gateway recovered');
      this.judge({ truth, honest, amount, own, status: last }, add);
    } else if (truth !== 'paid' && idKind === 'correct' && !faulty && first.state === 'pending' && !['forged', 'missing', 'return_only'].includes(callback) && !FORGERIES[callback] && !(profile.webhook && truth === 'cancelled')) {
      add('unpaid_unresolved', 'low');
    }
    if (own.reversed && last.state === 'paid') add('unpaid_confirmed', 'critical');
    if (profile.settle && profile.settle.required !== false && last.state === 'paid' && own.state === 'paid' && !own.settled && !own.reversed) {
      if (this.config.reconcile) await this.reconcile(order.orderId, trace);
      if (!own.settled) add('confirmed_not_settled', 'high');
    }
    if (last.state === 'paid' && last.applied !== undefined && last.applied !== 1) add('applied_wrong_count', 'critical');
    if (last.state !== 'paid' && last.applied > 0) add('applied_without_paid', 'critical');
    return { trace, findings, gateway: phase(own) };
  }

  async recover(order, trace) {
    let status = await this.settledStatus(order.orderId, trace, 'after recovery');
    if (status.state === 'paid') return status;
    if (this.config.reconcile) await this.reconcile(order.orderId, trace);
    else await this.sendResult(order, true, trace);
    status = await this.settledStatus(order.orderId, trace, 'after a second attempt');
    return status;
  }

  /** The rule the lab exists for: "paid" must mean the gateway really said this order is paid. */
  judge({ truth, honest, amount, own, status }, add) {
    if (status.state !== 'paid') return;
    if (truth !== 'paid') add('unpaid_confirmed', 'critical');
    else if (honest && ['under', 'tenth'].includes(amount)) add('underpaid_confirmed', 'critical');
    else if (honest && amount !== 'exact') add('overpaid_confirmed', 'medium');
    else if (!own.proofGiven) add('confirmed_without_proof', 'critical');
  }

  /** One honest payment and one cancelled payment. Nothing else is worth running until both work. */
  async checkSetup() {
    const notes = [];
    const trace = [];
    const order = await this.createOrder();
    const before = await this.readStatus(order.orderId);
    if (before.state !== 'pending') throw new SetupError(`A new order should be pending, but readStatus says "${before.value}"`);
    const { profile, createOrder, readStatus, reconcile, amountScale } = this.config;
    if (createOrder.amount) {
      const price = Number(extract(order.result, createOrder.amount));
      if (!Number.isFinite(price)) throw new SetupError(`createOrder.amount did not return a plain number: "${extract(order.result, createOrder.amount)}"`);
      const expected = Math.round(price * amountScale * 100) / 100;
      this.amountCheck = { ok: expected === order.payment.amount, expected, sent: order.payment.amount, unit: profile.amountUnit };
    } else notes.push('createOrder.amount is not set: the check for a wrong unit (Toman/Rial, dollars/cents) is skipped.');
    order.payment.state = 'paid';
    await this.sendResult(order, true, trace);
    const paid = await this.settledStatus(order.orderId, trace, 'honest payment');
    if (paid.state !== 'paid') {
      const verify = this.gateway.log.filter((e) => e.paymentId === order.payment.id && e.kind === 'verify').at(-1);
      throw new SetupError(`An honest, fully paid order was not confirmed: the app says "${paid.value}". Last verify call: ${verify ? `${verify.result} with ${JSON.stringify(verify.input)}` : 'none'}. If the app confirms in the background, raise settleMs; otherwise check the gateway profile.\n${trace.join('\n')}`);
    }
    if (paid.applied !== undefined && !Number.isFinite(paid.applied)) throw new SetupError('readStatus.appliedCount did not return a number');
    const cancelled = await this.createOrder();
    cancelled.payment.state = 'cancelled';
    await this.sendResult(cancelled, false, trace);
    await this.settledStatus(cancelled.orderId, trace, 'cancelled payment');
    if (!readStatus.appliedCount) notes.push('readStatus.appliedCount is not set: the lab cannot see a payment being applied twice.');
    if (!reconcile) notes.push('reconcile is not set: scenarios where the callback never arrives, or arrives during or after reconciliation, will not run.');
    if (!this.config.tamper) notes.push('tamper is not set: the lab cannot check whether a customer can change the price in the browser.');
    this.setup = { ok: true, notes, trace };
    return this.setup;
  }

  start(scenarios) {
    if (this.job?.running) throw new Error('A run is already in progress. Call get_report to follow it.');
    this.results = new Map();
    const job = { running: true, total: scenarios.length, startedAt: Date.now(), cancelled: false };
    this.job = job;
    const runnable = [];
    for (const scenario of scenarios) {
      if (NEEDS_RECONCILE.includes(scenario.callback) && !this.config.reconcile) this.results.set(scenario.id, { scenario, notRun: 'no reconcile hook is configured' });
      else runnable.push(scenario);
    }
    // A reconcile hook that is not limited to one order would disturb scenarios running beside it.
    const scoped = !this.config.reconcile || JSON.stringify(this.config.reconcile).includes('{{orderId}}');
    const workers = scoped ? this.config.parallel : 1;
    const work = async () => {
      while (runnable.length && !job.cancelled) {
        const scenario = runnable.shift();
        try {
          this.results.set(scenario.id, { scenario, ...(await this.runScenario(scenario)) });
        } catch (error) {
          this.results.set(scenario.id, { scenario, error: error.message });
          if (error instanceof SetupError) job.errors = (job.errors || 0) + 1;
          if (job.errors >= 10) job.cancelled = 'stopped after 10 setup errors';
        }
      }
    };
    job.done = Promise.all(Array.from({ length: workers }, work)).then(() => {
      for (const scenario of runnable) this.results.set(scenario.id, { scenario, notRun: job.cancelled || 'stopped' });
      job.running = false;
      job.seconds = Math.round((Date.now() - job.startedAt) / 1000);
    });
    return job;
  }

  async stop() {
    if (this.job) this.job.cancelled = this.job.cancelled || 'the gateway was stopped';
    await this.gateway.stop();
    // Let open scenarios finish, so they can't reach a gateway that is started next.
    if (this.job) await Promise.race([this.job.done, sleep(3000)]);
  }
}
