# Pardakht Lab

[فارسی](README.md)

Pardakht Lab is an MCP server that tests payment code. When your app says an order is paid, the money must have been paid. When it says rejected, it must not have been.

It starts a fake payment gateway on your machine. Your app talks to it like a normal gateway, and the lab makes payments succeed, fail, expire or stall halfway. It also forges callbacks, repeats them, and cuts the connection during verify. Then it reads the order status from your app and compares it with what the gateway knows.

You need Node.js 20 or newer. There are no packages to install, and you don't need a merchant account or an API key.

![A report listing critical and medium findings for a checkout with a planted bug](hub/media/screenshot.png)

## Works with any stack

The lab only sees HTTP, so your app can be written in Django, Laravel, Express, Go, .NET or anything else. It needs three things from your app:

- a gateway address you can change
- a way to start a test order (a URL or a command)
- a way to read that order's status (a URL or a command)

If your project doesn't have the last two, add small test-only routes for them and keep those out of production.

## Works with many gateways

The lab reads JSON, forms and SOAP. It knows gateways that settle after verify, gateways that hand out a receipt number, and gateways that send signed webhooks. These ship with it:

| `gateway.profile` | Flow |
| --- | --- |
| `generic` | JSON, callback, verify |
| `zarinpal-style` | JSON, callback, verify |
| `zibal-style` | JSON, numeric id, verify |
| `sep-style` (Saman) | JSON, receipt number, verify |
| `behpardakht-style` (Mellat) | SOAP, receipt number, verify, settle |
| `snapppay-style` | login token, verify, settle |
| `torobpay-style` | same as SnappPay |
| `stripe-style` (Checkout) | signed webhook, session lookup |

For any other gateway, give your agent its documentation and ask it to write a profile. A profile is a JSON file, so the lab's code doesn't change.

None of these is an exact copy of the real gateway. Each file in [`profiles/`](profiles) says under `checked` what its answers were compared with and which ones are unconfirmed. SnappPay, TorobPay, Saman and Mellat were only compared with an open-source PHP package, because we found no public documentation for them.

## Setup

Run this in the project you want to test:

```bash
claude mcp add pardakht-lab -- npx -y github:iamjalipo/pardakht-lab
```

On Windows, if the server doesn't start, put `cmd /c` before `npx`. You can also clone [the repository](https://github.com/iamjalipo/pardakht-lab) and use `node /path/to/pardakht-lab/server.mjs` as the command.

Any other MCP client can start the same command over stdio. If the client doesn't start it inside your project, set `PARDAKHT_LAB_DIR` to the project folder.

Ask your agent to "test my payment code with Pardakht Lab". It writes a `pardakht-lab.json` that says how to create a test order and read its status:

```json
{
  "baseUrl": "http://127.0.0.1:8000",
  "createOrder": { "method": "POST", "url": "/test/orders", "json": { "price": 120000 }, "orderId": { "path": "id" }, "amount": { "path": "price" } },
  "readStatus": { "url": "/test/orders/{{orderId}}", "path": "status", "paid": ["paid"], "rejected": ["failed"], "pending": ["pending"] },
  "reconcile": { "method": "POST", "url": "/test/orders/{{orderId}}/reconcile" },
  "gateway": { "profile": "generic" }
}
```

Your app's gateway address has to point to the lab, `http://127.0.0.1:4180` by default. If the address is hard-coded, you'll need to change that line yourself or let your agent do it. The lab only reports and never edits your code.

Use a test database. A full run creates several hundred orders.

## Scenarios

The lab combines five things that can vary:

| | Values |
| --- | --- |
| Payment | paid, failed, cancelled, expired, pending |
| Callback | genuine, forged, repeated, five at once, contradictory, during reconciliation, after reconciliation, never sent, failure while the payer is still paying |
| Payment id | correct, unknown, from another order, already used |
| Amount | exact, 10% less, 10% more, ten times, one tenth |
| Verify | normal, already verified, slow, dropped connection, HTTP 500, unreadable, temporary error |

Most combinations can't happen. With the generic gateway, the ones that can add up to 586, and four more cover a gateway that fails while a payment is starting. The report says how many ran and why any were skipped.

Other gateways change the list. The lab adds failures during settle, receipts taken from another order, webhooks with a missing or wrong signature, and payments that finish while the money is still on its way. It leaves out what can't happen there, such as a payer changing the amount.

`reconcile` is optional. Without it, the lab skips the scenarios that depend on your reconciliation job and says so in the report.

## Price changes in the browser

A customer can edit the checkout request with the browser's developer tools. To test that, add your real checkout request as `tamper`, not a test route that takes a price by design:

```json
"tamper": { "method": "POST", "url": "/checkout", "json": { "product": 7, "quantity": 1 }, "fields": ["quantity"] }
```

The lab sets each of `fields` to 1, 0, -1 and 0.01, and adds `price`, `amount`, `total` and `discount` to the request. You get a critical finding if the gateway is asked for less money, or if the order is confirmed for free. Use a quantity of 1, and add `headers` if checkout needs a login.

## Gateway profiles

Put a name from the table above, or the path of a JSON file inside your project, in `gateway.profile`. A profile only needs the parts that differ. To start from one that ships with the lab, name it in `extends`:

```json
"gateway": { "profile": { "extends": "zibal-style", "verify": { "path": "/v2/verify" } } }
```

For a gateway with webhooks, also set `gateway.webhookUrl` to your app's webhook address, and give your app the signing secret `whsec_pardakht_lab` or set your own in `gateway.webhookSecret`.

To add a gateway, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Limits

A clean report covers these scenarios on a fake gateway. Your code can still have payment bugs the lab doesn't look for. Refunds, payouts, subscriptions and product delivery are out of scope, and so are CSP headers and scripts injected into your pages (XSS). The lab accepts any login, and it doesn't check signatures or encryption that your app adds to its own requests.

The lab only sends requests to `localhost` and `127.0.0.1`. If your app runs in Docker, publish its port. The lab listens on the host's `127.0.0.1`: Docker Desktop containers reach it at `host.docker.internal:4180`, and on Linux the container needs `--network host`.

`pardakht-lab.json` can run commands instead of HTTP requests, but only after you set `PARDAKHT_LAB_ALLOW_COMMANDS=1`. Read the file before you do.

## Development

```bash
npm test
```

For every gateway, the tests run all scenarios against a small shop that handles payments correctly, which must get no findings. They also run copies of that shop with one planted bug each, and the lab has to catch every one.

Made by the team behind [Radical Hub](https://hub.radicaldevs.tech). MIT license.
