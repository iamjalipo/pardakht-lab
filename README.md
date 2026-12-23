# Pardakht Lab

[فارسی](README.fa.md)

Pardakht Lab is an MCP server that tests payment code. When your app says an order is paid, the money must have been paid. When it says rejected, it must not have been.

It starts a fake payment gateway on your machine. Your app talks to it like a normal gateway, and the lab makes payments succeed, fail, expire or stall halfway. It also forges callbacks, repeats them, and cuts the connection during verify. Then it reads the order status from your app and compares it with what the gateway knows.

You need Node.js 20 or newer. There are no packages to install, and you don't need a merchant account or an API key.

![A report listing critical and medium findings for a checkout with a planted bug](hub/media/screenshot.png)

## Setup

Clone this repository, then register the server in the project you want to test:

```bash
claude mcp add pardakht-lab -- node /path/to/pardakht-lab/server.mjs
```

Any other MCP client can start the same command over stdio.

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
| Callback | genuine, forged, repeated, five at once, contradictory, after reconciliation, never sent, failure while the payer is still paying |
| Payment id | correct, unknown, from another order, already used |
| Amount | exact, 10% less, 10% more, ten times, one tenth |
| Verify | normal, already verified, slow, dropped connection, HTTP 500, unreadable, temporary error |

Most combinations can't happen. The ones that can add up to 533, and four more cover a gateway that fails while a payment is starting. The report says how many ran and why any were skipped.

`reconcile` is optional. Without it, the lab skips the scenarios that depend on your reconciliation job and says so in the report.

## Gateways

The built-in gateway uses generic field names. If your code expects different ones, write a profile with only the parts that differ and put its path in `gateway.profile`. The file must be inside your project.

[`profiles/zarinpal-style.json`](profiles/zarinpal-style.json) follows ZarinPal's v4 API. Three of its answers were checked against the sandbox. The rest are listed as `unconfirmed` in the file, so don't treat it as an exact copy.

To add a gateway, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Limits

A clean report covers these scenarios on a fake gateway. Your code can still have payment bugs the lab doesn't look for. Refunds, settlement and product delivery are out of scope.

The lab only sends requests to `localhost` and `127.0.0.1`. If your app runs in Docker, publish its port and make sure the container can reach the lab on the host.

`pardakht-lab.json` can run commands instead of HTTP requests, but only after you set `PARDAKHT_LAB_ALLOW_COMMANDS=1`. Read the file before you do.

## Development

```bash
npm test
```

The tests run every scenario against a small shop that handles payments correctly, which must get no findings. They also run ten copies of that shop with one bug each, and the lab has to catch all ten.

Made by the team behind [Radical Hub](https://hub.radicaldevs.tech). MIT license.
