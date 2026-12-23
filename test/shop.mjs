import { createHmac, timingSafeEqual } from 'node:crypto';
import http from 'node:http';

export const SECRET = 'whsec_pardakht_lab';
const returned = (text) => text.match(/<return>([^<]*)<\/return>/)?.[1];

/**
 * Correct payment code for each gateway, as its merchants would write it.
 * start() returns the payment id. check() asks the gateway and returns paid, unpaid or unknown.
 */
const DRIVERS = {
  zarinpal: {
    start: async ({ ask, order, callback }) => (await ask('/request.json', { json: { amount: order.price, callback_url: callback, metadata: { order_id: String(order.id) } } })).data.data.authority,
    async check({ ask, order }) {
      const { data } = await ask('/verify.json', { json: { amount: order.price, authority: order.paymentId } });
      if ([100, 101].includes(data.data?.code)) return 'paid';
      return data.errors?.code === -51 ? 'unpaid' : 'unknown';
    },
  },
  zibal: {
    start: async ({ ask, order, callback }) => (await ask('/v1/request', { json: { merchant: 'zibal', amount: order.price * 10, callbackUrl: callback, orderId: String(order.id) } })).data.trackId,
    async check({ ask, order, bug }) {
      const { data } = await ask('/v1/verify', { json: { merchant: 'zibal', trackId: order.paymentId } });
      if ([100, 201].includes(data.result)) return bug('ignoreAmount') || data.amount === order.price * 10 ? 'paid' : 'unknown';
      return data.result === 202 && data.status !== -1 ? 'unpaid' : 'unknown';
    },
  },
  sep: {
    start: async ({ ask, order, callback }) => (await ask('/onlinepg/onlinepg', { json: { action: 'token', TerminalId: '1', Amount: order.price * 10, ResNum: String(order.id), RedirectUrl: callback } })).data.token,
    async check({ ask, order, params, orders, bug }) {
      if (params) {
        if (params.Token !== order.paymentId || params.ResNum !== String(order.id)) return 'unknown';
        if (params.Status !== '2' && !order.receipt) return 'unpaid';
        const taken = [...orders.values()].some((other) => other !== order && other.receipt === params.RefNum);
        if (taken && !bug('reuseReceipt')) return 'unknown';
      }
      const receipt = params?.RefNum || order.receipt;
      if (!receipt) return 'unknown';
      order.receipt = receipt; // keep it before asking: the answer may never arrive
      const { data } = await ask('/verifyTxnRandomSessionkey/ipg/VerifyTransaction', { json: { RefNum: receipt, TerminalNumber: 1 } });
      if (data.ResultCode === -2) order.receipt = undefined;
      return [0, 2].includes(data.ResultCode) && data.TransactionDetail.AffectiveAmount === order.price * 10 ? 'paid' : 'unknown';
    },
  },
  behpardakht: {
    async start({ soap, order, callback }) {
      const [code, id] = (await soap('bpPayRequest', { terminalId: 1, userName: 'u', userPassword: 'p', orderId: order.id, amount: order.price * 10, callBackUrl: callback })).split(',');
      if (code !== '0') throw new Error(code);
      return id;
    },
    async check({ soap, order, params, bug }) {
      const trusting = bug('trustCallbackOrder');
      if (params) {
        if (params.RefId !== order.paymentId || (params.SaleOrderId !== String(order.id) && !trusting)) return 'unknown';
        if (params.ResCode !== '0' && !order.receipt) return 'unpaid';
      }
      const receipt = params?.SaleReferenceId || order.receipt;
      if (!receipt) return 'unknown';
      order.receipt = receipt; // keep it before asking: the answer may never arrive
      const args = { terminalId: 1, userName: 'u', userPassword: 'p', orderId: order.id, saleOrderId: trusting && params ? params.SaleOrderId : order.id, saleReferenceId: receipt };
      const verified = await soap('bpVerifyRequest', args);
      if (verified === '42') order.receipt = undefined;
      if (!['0', '43'].includes(verified)) return 'unknown';
      if (bug('skipSettle')) return 'paid';
      let settled;
      try {
        settled = await soap('bpSettleRequest', args);
      } catch (error) {
        if (!bug('reverseWhenUnsure')) throw error;
      }
      if (['0', '45'].includes(settled)) return 'paid';
      if (!bug('reverseWhenUnsure')) return 'unknown';
      await soap('bpReversalRequest', args);
      order.reversed = true;
      return 'unpaid';
    },
  },
  snapppay: {
    async start({ ask, order, callback }) {
      const { data } = await ask('/api/online/v1/oauth/token', { form: { grant_type: 'password', scope: 'online-merchant' } });
      const headers = { authorization: `Bearer ${data.access_token}` };
      return (await ask('/api/online/payment/v1/token', { headers, json: { amount: order.price * 10, returnURL: callback, transactionId: String(order.id), paymentMethodTypeDto: 'INSTALLMENT' } })).data.response.paymentToken;
    },
    async check({ ask, order, bug }) {
      const call = async (step) => (await ask(`/api/online/payment/v1/${step}`, { json: { paymentToken: order.paymentId } })).data.successful === true;
      if (!(await call('verify'))) {
        const { data } = await ask(`/api/online/payment/v1/status?paymentToken=${order.paymentId}`, { method: 'GET' });
        const status = data.response?.status;
        if (status === 'SETTLE') return 'paid';
        if (status !== 'VERIFY') return status === 'REVERT' ? 'unpaid' : 'unknown';
      }
      if (bug('skipSettle')) return 'paid';
      return (await call('settle')) ? 'paid' : 'unknown';
    },
  },
  stripe: {
    async start({ ask, order, callback }) {
      const { data } = await ask('/v1/checkout/sessions', { form: {
        mode: 'payment', client_reference_id: String(order.id), success_url: `${callback}&session_id={CHECKOUT_SESSION_ID}`, cancel_url: `${callback}&cancel=1`,
        'line_items[0][quantity]': '1', 'line_items[0][price_data][currency]': 'usd', 'line_items[0][price_data][unit_amount]': String(order.price),
      } });
      return data.id;
    },
    async check({ ask, order, bug, params }) {
      const session = bug('trustSessionId') && params?.session_id ? params.session_id : order.paymentId;
      const { status, data } = await ask(`/v1/checkout/sessions/${session}`, { method: 'GET' });
      if (status !== 200) return 'unknown';
      if (data.payment_status === 'paid') return 'paid';
      return data.status === 'expired' ? 'unpaid' : 'unknown';
    },
    /** Returns the order's payment id and the verdict, or null for an event that must be refused. */
    webhook({ headers, text, bug }) {
      const parts = Object.fromEntries((headers['stripe-signature'] ?? '').split(',').map((part) => part.split('=')));
      const expected = createHmac('sha256', SECRET).update(`${parts.t}.${text}`).digest();
      const given = Buffer.from(parts.v1 ?? '', 'hex');
      const genuine = given.length === expected.length && timingSafeEqual(given, expected) && Math.abs(Date.now() / 1000 - parts.t) < 300;
      if (!genuine && !bug('noSignature')) return null;
      const { type, data: { object } } = JSON.parse(text);
      if (['checkout.session.expired', 'checkout.session.async_payment_failed'].includes(type)) return [object.id, 'unpaid'];
      return [object.id, object.payment_status === 'paid' || bug('ignorePaymentStatus') ? 'paid' : 'unknown'];
    },
  },
};
DRIVERS.torobpay = DRIVERS.snapppay;

export const hasDriver = (name) => Object.hasOwn(DRIVERS, name);

/** A small shop with correct payment handling for one gateway. Each bug switch breaks one rule. */
export async function startShop(name, bugs = []) {
  const driver = DRIVERS[name];
  const bug = (key) => bugs.includes(key);
  const orders = new Map();
  let next = 1;
  const app = { gateway: '' };

  const ask = async (path, { method = 'POST', json, form, xml, headers = {} } = {}) => {
    const type = json ? 'application/json' : form ? 'application/x-www-form-urlencoded' : xml ? 'text/xml' : undefined;
    const res = await fetch(app.gateway + path, { method, body: json ? JSON.stringify(json) : form ? new URLSearchParams(form) : xml, headers: { ...headers, ...(type ? { 'content-type': type } : {}) }, signal: AbortSignal.timeout(5000) });
    const text = await res.text();
    return { status: res.status, text, data: xml ? undefined : JSON.parse(text) };
  };
  const soap = async (method, args) => {
    const body = Object.entries(args).map(([key, value]) => `<${key}>${String(value).replace(/&/g, '&amp;')}</${key}>`).join('');
    const { text } = await ask('/pgwchannel/services/pgw', { xml: `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><b:${method} xmlns:b="http://interfaces.core.sw.bps.com/">${body}</b:${method}></s:Body></s:Envelope>` });
    const value = returned(text);
    if (value === undefined) throw new Error('unreadable answer');
    return value;
  };

  /** One verdict at a time for each order. A failed order may still become paid; a paid one is final. */
  const decide = (order, verdict) => {
    const work = order.lock.then(async () => {
      if (order.status === 'paid' || order.reversed) return;
      const answer = await verdict().catch(() => 'unknown');
      if (answer === 'paid') {
        order.status = 'paid';
        order.applied += 1;
      } else if (answer === 'unpaid') order.status = 'failed';
    });
    order.lock = work;
    return work;
  };
  const view = ({ id, price, status, applied }) => ({ id, price, status, applied });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    let text = '';
    for await (const chunk of req) text += chunk;
    const base = `http://127.0.0.1:${server.address().port}`;
    if (url.pathname === '/orders') {
      const order = { id: next++, price: 120000, status: 'pending', applied: 0, lock: Promise.resolve() };
      orders.set(order.id, order);
      try {
        order.paymentId = await driver.start({ ask, soap, order, callback: `${base}/callback?order=${order.id}` });
      } catch {
        order.status = 'failed';
      }
      return send(200, view(order));
    }
    if (url.pathname === '/webhook') {
      const event = driver.webhook({ headers: req.headers, text, bug });
      if (!event) return send(400, {});
      const order = [...orders.values()].find((o) => o.paymentId === event[0]);
      if (order) await decide(order, async () => event[1]);
      return send(200, {});
    }
    const [, id, reconcile] = url.pathname.match(/^\/orders\/(\d+)(\/reconcile)?$/) || [];
    const order = orders.get(Number(id ?? url.searchParams.get('order')));
    if (!order) return send(404, {});
    if (reconcile) await decide(order, () => driver.check({ ask, soap, order, orders, bug }));
    else if (!id) {
      const params = { ...Object.fromEntries(url.searchParams), ...Object.fromEntries(new URLSearchParams(text)) };
      await decide(order, () => driver.check({ ask, soap, order, orders, bug, params }));
    }
    return send(200, view(order));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  app.url = `http://127.0.0.1:${server.address().port}`;
  app.stop = () => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); };
  return app;
}
