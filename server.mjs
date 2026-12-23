#!/usr/bin/env node
// Pardakht Lab: an MCP server over stdio (newline-delimited JSON-RPC) with no dependencies.
import fs from 'node:fs';
import readline from 'node:readline';
import { EXAMPLE_CONFIG, GENERIC_PROFILE, bundledProfiles, loadConfig } from './lib/config.mjs';
import { Lab } from './lib/runner.mjs';
import { renderReport, summarize } from './lib/report.mjs';
import { AXES, EXTRA_AXES, buildScenarios, selectScenarios } from './lib/scenarios.mjs';
import { sleep } from './lib/util.mjs';

const { version } = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const scenarios = () => lab?.scenarios ?? buildScenarios(GENERIC_PROFILE);
let lab = null;

const json = (value) => JSON.stringify(value, null, 2);
const needLab = () => {
  if (!lab) throw new Error('The gateway is not running. Call start_gateway first.');
  return lab;
};
const report = (lang) => renderReport(summarize(needLab()), { lang, excluded: scenarios().excluded, possible: scenarios().list.length });
const LANG = { type: 'string', enum: ['fa', 'en'], description: 'Report language (default en). Use fa when the user writes Persian.' };
const SELECT = {
  level: { type: 'string', enum: ['full', 'quick'], description: 'full (default): every possible scenario. quick: one thing going wrong at a time.' },
  filter: { type: 'string', description: 'Only scenarios whose id contains this text, e.g. "pending/" or "/drop"' },
  ids: { type: 'array', items: { type: 'string' }, description: 'Only these exact scenario ids' },
};

const TOOLS = {
  config_help: {
    description: 'Explain pardakht-lab.json: how the lab creates an order, reads its payment status, and matches the field names of the user\'s gateway. Read this first.',
    input: {},
    run: () => `Create pardakht-lab.json in the project folder, with the user's agreement. Example:

${json(EXAMPLE_CONFIG)}

- createOrder: starts ONE new unpaid order through the app's real payment code. Use "json" or "form", and "headers" for a login cookie. {{n}} is a new number each time.
  orderId says where the id is: {"path": "a.b"} for JSON or {"match": "regex(group)"} for text and redirects. Leave it out if the app sends the order id to the gateway.
  amount + amountUnit are the order's price; they enable the check for a wrong unit. Units: "toman" or "rial", and "major" or "minor" for currencies such as dollars and cents.
- readStatus: read-only. "path" or "match" finds the value; paid/rejected/pending list the app's own values for each state.
  appliedCount (optional) returns how many times the payment took effect. Without it, double application is not checked.
- reconcile (optional): runs the app's job that re-checks open payments. Include {{orderId}} so scenarios can run in parallel.
- Any hook may use {"command": ["python", "manage.py", "..."]} instead of a URL. Commands only run when the user has set PARDAKHT_LAB_ALLOW_COMMANDS=1.
- tamper (optional): checks whether a customer can lower the price in the browser. Copy the REAL checkout request, not a test route that takes a price by design: {"method": "POST", "url": "/checkout", "json": {"product": 7, "quantity": 1}, "fields": ["quantity"]}. fields lists what a customer could change; use a quantity of 1. The lab changes each one, and also adds price, amount, total and discount. The answer must match createOrder.orderId, and it needs the same "headers" if a login is required.
- settleMs: wait before reading the status, for apps that confirm in the background. slowMs: delay of a slow gateway. parallel: scenarios at once (default 4).
- gateway.profile: "generic", a gateway that ships with the lab (${bundledProfiles().join(', ')}), a path to a JSON file in the project, or an object. A profile only needs the parts that differ from the built-in gateway below, or from another one named in "extends".
- gateway.webhookUrl: the app's webhook address, for gateways with signed webhooks (stripe-style). gateway.webhookSecret must equal the app's signing secret (default whsec_pardakht_lab).

The built-in gateway:

${json(GENERIC_PROFILE)}

For a gateway that isn't listed, read its documentation and write a profile. Besides the parts above, a profile may have: settle and reverse (steps after verify), extra (fixed answers, such as a login token), soap (path, namespace, operations), webhook (signature and body), words (the gateway's names for the lab's states), callback.failedParams, idFormat "number", amountFixed, autoReverse, and verify.fields.reference for a receipt number that only the callback carries. The bundled files in ${bundledProfiles.folder} are examples of each.
In a profile, {{paymentId}} may also be part of a path. callback.method can be "POST"; it sends a form, or JSON with "format": "json". If verify.fields has no "amount", the gateway does not compare amounts and the app must.

The app's gateway address must point to the URL start_gateway returns. If it is hard-coded, show the user the line; this tool never edits code.
Use a test database: the run creates several hundred orders. All URLs must be on this machine.`,
  },
  start_gateway: {
    description: 'Start the local test gateway from pardakht-lab.json and return its address. Point the app\'s gateway address to it and restart the app.',
    input: {
      config: { type: 'string', description: 'Config file inside the project (default pardakht-lab.json)' },
      port: { type: 'integer', minimum: 1024, maximum: 65535, description: 'Fixed port (default 4180)' },
    },
    run: async ({ config, port = 4180 }) => {
      const next = new Lab(loadConfig(config));
      if (lab) await lab.stop();
      lab = null;
      await next.gateway.start(port);
      lab = next;
      const { profile } = next.config;
      return `Gateway "${profile.name}" is running at ${next.gateway.url}\n- payment request: ${next.gateway.url}${profile.request.path}\n- payment page: ${next.gateway.url}${profile.payPath}\n- verify: ${next.gateway.url}${profile.verify.path}\n\nPoint the app to it, restart the app, then call check_setup.`;
    },
  },
  check_setup: {
    description: 'Run one honest payment and one cancelled payment to prove the lab is connected correctly. Must pass before run_scenarios.',
    input: {},
    run: async () => {
      const setup = await needLab().checkSetup();
      const { amountCheck } = lab;
      const amount = amountCheck && !amountCheck.ok ? `\nWRONG AMOUNT: expected ${amountCheck.expected} ${amountCheck.unit}, the app sent ${amountCheck.sent}.` : '';
      return `Connected.${amount}\n${setup.trace.join('\n')}${setup.notes.map((note) => `\nNote: ${note}`).join('')}`;
    },
  },
  list_scenarios: {
    description: 'List scenario ids and what each part of an id means. Ids read payment/callback/id/amount/verify.',
    input: { level: SELECT.level, filter: SELECT.filter },
    run: (args) => {
      const { list } = scenarios();
      const chosen = selectScenarios(list, args);
      const shown = chosen.slice(0, 200).map((s) => s.id);
      return `${chosen.length} of ${list.length} scenarios.\nAxes: ${json({ ...AXES, ...EXTRA_AXES })}\n${shown.join('\n')}${chosen.length > shown.length ? `\n… and ${chosen.length - shown.length} more; narrow with filter` : ''}`;
    },
  },
  run_scenarios: {
    description: 'Run scenarios against the app and report where its verdict differs from what really happened. A long run continues in the background; follow it with get_report. Only reports; never edits code.',
    input: { ...SELECT, wait_seconds: { type: 'integer', minimum: 0, maximum: 300, description: 'How long to wait before returning (default 45)' }, lang: LANG },
    run: async ({ wait_seconds: wait = 45, lang, ...selection }) => {
      if (!needLab().setup?.ok) throw new Error('Call check_setup first; it has not passed yet.');
      const chosen = selectScenarios(scenarios().list, selection);
      if (!chosen.length) throw new Error('No scenario matches');
      const job = lab.start(chosen);
      await Promise.race([job.done, sleep(wait * 1000)]);
      return report(lang);
    },
  },
  get_report: {
    description: 'Get the report of the current or last run, or the step-by-step trace of one scenario.',
    input: { lang: LANG, scenario: { type: 'string', description: 'A scenario id, to see exactly what happened in it' } },
    run: ({ lang, scenario }) => {
      if (!scenario) return report(lang);
      const result = needLab().results.get(scenario);
      if (!result) throw new Error(`${scenario} has not run`);
      return json(result);
    },
  },
  inspect_requests: {
    description: 'Show the latest requests the app sent to the gateway, to debug a connection or a finding.',
    input: { payment_id: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Default 20' } },
    run: ({ payment_id: id, limit = 20 }) => json(needLab().gateway.log.filter((entry) => !id || entry.paymentId === id).slice(-limit)),
  },
  stop_gateway: {
    description: 'Stop the test gateway. Remind the user to restore the app\'s real gateway address.',
    input: {},
    run: async () => {
      await needLab().stop();
      lab = null;
      return 'Stopped. Restore the app\'s real gateway address.';
    },
  },
};

/** A misspelled option must not quietly run something else. */
function checkArguments(input, args) {
  for (const [name, value] of Object.entries(args)) {
    const rule = Object.hasOwn(input, name) ? input[name] : null;
    if (!rule) throw new Error(`Unknown option "${name}". Options: ${Object.keys(input).join(', ') || 'none'}`);
    const type = { integer: Number.isInteger(value), string: typeof value === 'string', array: Array.isArray(value) && value.every((entry) => typeof entry === 'string') }[rule.type];
    if (!type) throw new Error(`${name} must be ${rule.type === 'array' ? 'a list of strings' : `a ${rule.type}`}`);
    if (rule.enum && !rule.enum.includes(value)) throw new Error(`${name} must be one of: ${rule.enum.join(', ')}`);
    if (value < rule.minimum || value > rule.maximum) throw new Error(`${name} must be from ${rule.minimum} to ${rule.maximum}`);
  }
}

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);

async function handle(message) {
  const { id, method } = message;
  const params = message.params ?? {};
  if (id === undefined || id === null) return;
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOLS[0], capabilities: { tools: {} }, serverInfo: { name: 'pardakht-lab', version }, instructions: 'Checks that an app\'s payment verdict matches reality, using a local test gateway. Order: config_help, start_gateway, check_setup, run_scenarios. It only reports. Do not change payment code unless the user asks.' } });
  } else if (method === 'ping') {
    send({ id, result: {} });
  } else if (method === 'tools/list') {
    send({ id, result: { tools: Object.entries(TOOLS).map(([name, tool]) => ({ name, description: tool.description, inputSchema: { type: 'object', properties: tool.input, additionalProperties: false } })) } });
  } else if (method === 'tools/call') {
    const tool = Object.hasOwn(TOOLS, params.name) ? TOOLS[params.name] : null;
    if (!tool) return void send({ id, error: { code: -32602, message: `Unknown tool: ${params.name}` } });
    try {
      const args = params.arguments ?? {};
      checkArguments(tool.input, args);
      send({ id, result: { content: [{ type: 'text', text: await tool.run(args) }] } });
    } catch (error) {
      send({ id, result: { content: [{ type: 'text', text: error.message }], isError: true } });
    }
  } else {
    send({ id, error: { code: -32601, message: 'Method not found' } });
  }
}

readline.createInterface({ input: process.stdin })
  .on('line', (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    handle(message).catch((error) => process.stderr.write(`${error.stack}\n`));
  })
  .on('close', async () => {
    if (lab) await lab.stop();
    process.exit(0);
  });
