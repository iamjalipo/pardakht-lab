import http from 'node:http';

/**
 * A tiny shop with correct payment handling. Each bug switch breaks exactly one rule.
 */
export async function startApp({ bugs = [] } = {}) {
  const bug = (name) => bugs.includes(name);
  const orders = new Map();
  let next = 1;
  const app = { gateway: '', orders };

  const ask = async (path, body, timeout = 800) => {
    const res = await fetch(app.gateway + path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(timeout) });
    return res.json();
  };
  const apply = (order) => { order.status = 'paid'; order.applied = bug('applyEarly') ? 1 : order.applied + 1; };

  async function settle(order, paymentId) {
    if (order.status !== 'pending') return;
    if (bug('applyEarly')) order.applied = 1;
    let answer;
    try {
      answer = await ask('/verify', { payment_id: paymentId, amount: order.price }, bug('failClosed') ? 800 : 5000);
    } catch {
      if (bug('failOpen')) apply(order);
      if (bug('failClosed')) order.status = 'failed';
      return;
    }
    if (order.status !== 'pending' && !bug('race')) return; // another callback finished first
    if (answer.ok && (bug('ignoreAmount') || Number(answer.amount) === order.price)) apply(order);
    else if (['failed', 'cancelled', 'expired'].includes(answer.status)) order.status = 'failed';
    else if (bug('hasty') && answer.status === 'pending') order.status = 'failed';
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    try {
      if (req.method === 'POST' && url.pathname === '/orders') {
        let text = '';
        for await (const chunk of req) text += chunk;
        const { quantity = 1, price, discount = 0 } = text ? JSON.parse(text) : {};
        if (!bug('anyQuantity') && !(Number.isInteger(quantity) && quantity > 0)) return send(400, {});
        const each = bug('trustPrice') && price !== undefined ? price : bug('trustDiscount') ? 120000 * (1 - discount / 100) : 120000;
        const order = { id: next++, price: each * quantity, status: 'pending', applied: 0 };
        orders.set(order.id, order);
        if (bug('freeWhenZero') && order.price <= 0) {
          order.status = 'paid';
          return send(200, order);
        }
        const amount = bug('rial') ? order.price * 10 : order.price;
        try {
          const answer = await ask('/request', { amount, callback_url: `http://127.0.0.1:${server.address().port}/callback?order=${order.id}` }, 5000);
          order.paymentId = answer.payment_id;
        } catch (error) {
          if (bug('startCrash')) throw error;
          order.status = 'failed';
          return send(200, order);
        }
        return send(200, order);
      }
      const byPath = url.pathname.match(/^\/orders\/(\d+)(\/reconcile)?$/);
      if (byPath) {
        const order = orders.get(Number(byPath[1]));
        if (byPath[2] && !bug('noReconcile')) await settle(order, order.paymentId);
        if (byPath[2] && bug('reconcileTwice') && order.status === 'paid') order.applied += 1;
        return send(200, order);
      }
      if (url.pathname === '/callback') {
        const order = orders.get(Number(url.searchParams.get('order')));
        const paymentId = url.searchParams.get('payment_id');
        const ok = url.searchParams.get('status') === 'OK';
        if (bug('trustCallback')) {
          if (order.status === 'pending') { if (ok) apply(order); else order.status = 'failed'; }
        } else if (bug('trustNok') && !ok) {
          if (order.status === 'pending') order.status = 'failed';
        } else if (paymentId === order.paymentId || bug('anyPaymentId')) await settle(order, paymentId);
        return send(200, { status: order.status });
      }
      return send(404, {});
    } catch (error) {
      return send(500, { error: error.message });
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  app.url = `http://127.0.0.1:${server.address().port}`;
  app.stop = () => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); };
  return app;
}
