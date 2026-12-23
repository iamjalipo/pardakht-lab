# Contributing

Issues and pull requests are welcome in English or Persian. Run `npm test` before you open a pull request.

## Add a gateway

1. Copy `profiles/zarinpal-style.json` to `profiles/<name>.json` and set `name` to the same `<name>`.
2. Replace the paths, field names and answers with your gateway's.
3. Compare the answers with the gateway's sandbox or official documentation.
4. Fill in `checked`: the date, what you compared with, and which answers you confirmed. List the others under `unconfirmed`.

`npm test` picks the file up and runs a payment through it. Users can then choose it by name in `gateway.profile`. A profile with unconfirmed answers is fine as long as it says so.

Don't include merchant ids, API keys, card numbers or answers copied from real payments.

## Add a scenario or a rule

Add a bug switch to `test/reference-app.mjs` that the lab misses today, and a test that expects it to be caught. The correct shop must still get no findings.

## Report a wrong finding

Send the scenario id and its trace from `get_report`. Remove anything private first.
