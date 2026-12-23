import { spawn } from 'node:child_process';

/** A problem with the lab's configuration, not with the payment code under test. */
export class SetupError extends Error {}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function getPath(value, dotted) {
  return String(dotted).split('.').reduce((acc, key) => (acc == null ? undefined : acc[key]), value);
}

/** A form key such as "items[0][qty]" is used as it is; anything else is a dotted path. */
export const readField = (body, field) => (Object.hasOwn(body, field) ? body[field] : getPath(body, field));

/** A copy of `body` in which one field has another value. */
export function withField(body, field, value) {
  const copy = structuredClone(body);
  const keys = Object.hasOwn(copy, field) || readField(copy, field) === undefined ? [field] : field.split('.');
  const last = keys.pop();
  keys.reduce((node, key) => node[key], copy)[last] = value;
  return copy;
}

/** Replace {{name}} everywhere. A string that is only "{{name}}" keeps the value's type. */
export function fill(template, vars) {
  if (typeof template === 'string') {
    const whole = template.match(/^\{\{(\w+)\}\}$/);
    if (whole && whole[1] in vars) return vars[whole[1]];
    return template.replace(/\{\{(\w+)\}\}/g, (all, name) => (name in vars ? String(vars[name]) : all));
  }
  if (Array.isArray(template)) return template.map((entry) => fill(entry, vars));
  if (template && typeof template === 'object') {
    return Object.fromEntries(Object.entries(template).map(([key, entry]) => [key, fill(entry, vars)]));
  }
  return template;
}

/** The lab sends forged callbacks, so it only ever talks to this machine. */
export function assertLocal(url, what) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new SetupError(`${what} is not a valid URL: ${url}`);
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const local = host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127(?:\.\d{1,3}){3}$/.test(host);
  if (!local || !/^https?:$/.test(parsed.protocol)) {
    throw new SetupError(`${what} must point to this machine (localhost or 127.0.0.1), got ${parsed.origin}. Pardakht Lab never sends requests to other hosts.`);
  }
  return parsed;
}

export async function http(url, { method = 'GET', headers = {}, json, form, body, timeoutMs = 30_000 } = {}, what = 'URL') {
  assertLocal(url, what);
  const init = { method, headers: { ...headers }, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) };
  if (body !== undefined) init.body = body;
  else if (json !== undefined) {
    init.body = JSON.stringify(json);
    init.headers['content-type'] = 'application/json';
  } else if (form !== undefined) {
    init.body = new URLSearchParams(form).toString();
    init.headers['content-type'] = 'application/x-www-form-urlencoded';
  }
  const res = await fetch(url, init);
  return { status: res.status, text: await res.text(), location: res.headers.get('location') || '' };
}

function runCommand(argv, cwd, timeoutMs = 60_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { cwd, shell: false, windowsHide: true, timeout: timeoutMs });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => reject(new SetupError(`Could not run ${argv[0]}: ${error.message}`)));
    child.on('close', (code) => resolve({ status: code === 0 ? 200 : 500, text: stdout.trim() || stderr.trim(), location: '' }));
  });
}

/** Run a configured hook: an HTTP request to the local app, or (when allowed) a command. */
export async function runHook(hook, vars, { baseUrl, cwd, name }) {
  if (hook.command) {
    if (process.env.PARDAKHT_LAB_ALLOW_COMMANDS !== '1') {
      throw new SetupError(`${name} uses a command, which is off by default. Read the command, then set PARDAKHT_LAB_ALLOW_COMMANDS=1 for this server and restart it, or use an HTTP hook.`);
    }
    if (!Array.isArray(hook.command) || !hook.command.length) throw new SetupError(`${name}.command must be an array such as ["python", "manage.py", "…"]`);
    return runCommand(fill(hook.command, vars).map(String), cwd);
  }
  if (!hook.url) throw new SetupError(`${name} needs "url" or "command"`);
  const inUrl = Object.fromEntries(Object.entries(vars).map(([key, value]) => [key, encodeURIComponent(value)]));
  const target = fill(hook.url, inUrl);
  if (!URL.canParse(target, baseUrl || undefined)) throw new SetupError(`${name}.url is not a valid URL: ${target}. Set baseUrl or use a full address.`);
  const url = new URL(target, baseUrl || undefined).href;
  try {
    return await http(url, {
      method: hook.method || 'GET',
      headers: fill(hook.headers || {}, vars),
      json: hook.json === undefined ? undefined : fill(hook.json, vars),
      form: hook.form === undefined ? undefined : fill(hook.form, vars),
    }, `${name}.url`);
  } catch (error) {
    if (error instanceof SetupError) throw error;
    throw new SetupError(`${name} could not reach the app at ${url}: ${error.cause?.code || error.message}`);
  }
}

/** Read one value from a hook result: {"path": "a.b"} for JSON, {"match": "regex(group)"} for text or Location. */
export function extract(result, rule) {
  if (rule.match) {
    const found = `${result.location}\n${result.text}`.match(new RegExp(rule.match));
    return found ? (found[1] ?? found[0]) : undefined;
  }
  try {
    return getPath(JSON.parse(result.text), rule.path);
  } catch {
    return undefined;
  }
}
