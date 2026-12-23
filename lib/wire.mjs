// How messages look on the wire: JSON, forms, XML and SOAP in; JSON, text and SOAP out; signed webhooks.
import { createHmac } from 'node:crypto';

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (text) => text.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (all, hex, dec, name) => {
  if (name) return ENTITIES[name] ?? all;
  const code = hex ? parseInt(hex, 16) : Number(dec);
  return code <= 0x10ffff ? String.fromCodePoint(code) : all;
});
export const escapeXml = (value) => String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** A small XML reader for requests: elements become keys, prefixes and attributes are dropped. */
export function parseXml(text) {
  const root = {};
  const stack = [{ children: root, text: '' }];
  const open = [];
  for (const [token, cdata, close, name, selfClosing] of text.matchAll(/<!\[CDATA\[([\s\S]*?)\]\]>|<(\/)?(?:[\w.-]+:)?([\w.-]+)(?:\s[^<>]*?)?(\/)?>|[^<]+/g)) {
    const top = stack.at(-1);
    if (cdata !== undefined) top.text += cdata;
    else if (!name) top.text += token.startsWith('<') ? '' : decode(token);
    else if (close) {
      if (open.at(-1) !== name) throw new Error(`Unexpected </${name}>`);
      open.pop();
      stack.pop();
      stack.at(-1).children[name] = Object.keys(top.children).length ? top.children : top.text.trim();
    } else if (selfClosing) top.children[name] = '';
    else {
      open.push(name);
      stack.push({ children: {}, text: '' });
    }
  }
  if (open.length) throw new Error(`<${open.at(-1)}> is not closed`);
  return root;
}

/** "a[b][0]=1" becomes {a: {b: {0: 1}}}, so profiles can point at it with the path a.b.0. */
function parseForm(entries) {
  const result = {};
  for (const [key, value] of entries) {
    const keys = key.replace(/\]/g, '').split('[');
    if (keys.some((part) => ['__proto__', 'constructor', 'prototype'].includes(part))) continue;
    const last = keys.pop();
    let node = result;
    for (const part of keys) node = typeof node[part] === 'object' ? node[part] : (node[part] = {});
    node[last] = value;
  }
  return result;
}

/** Read a request whatever its format. For SOAP, `operation` is the called method and `input` its arguments. */
export function parseRequest(text, query) {
  const fromQuery = parseForm(query);
  const body = text.trim();
  if (!body) return { input: fromQuery };
  if (body.startsWith('<')) {
    const xml = parseXml(body);
    const soapBody = xml.Envelope?.Body;
    if (!soapBody) return { input: { ...fromQuery, ...xml } };
    const [operation] = Object.keys(soapBody);
    return { operation, input: { ...fromQuery, ...(typeof soapBody[operation] === 'object' ? soapBody[operation] : {}) } };
  }
  try {
    return { input: { ...fromQuery, ...JSON.parse(body) } };
  } catch {
    return { input: { ...fromQuery, ...parseForm(new URLSearchParams(body)) } };
  }
}

/** Turn an answer from a profile into bytes. In a SOAP profile the body is the method's return value. */
export function renderAnswer({ body, headers = {}, type }, { soap, operation }) {
  if (soap && operation) {
    const inner = body && typeof body === 'object' ? Object.entries(body).map(([key, value]) => `<${key}>${escapeXml(value)}</${key}>`).join('') : `<return>${escapeXml(body)}</return>`;
    return {
      headers: { 'content-type': 'text/xml; charset=utf-8', ...headers },
      text: `<?xml version="1.0" encoding="UTF-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><ns1:${operation}Response xmlns:ns1="${escapeXml(soap.namespace)}">${inner}</ns1:${operation}Response></soap:Body></soap:Envelope>`,
    };
  }
  if (typeof body === 'string') return { headers: { 'content-type': type || 'text/plain; charset=utf-8', ...headers }, text: body };
  return { headers: { 'content-type': type || 'application/json; charset=utf-8', ...headers }, text: JSON.stringify(body) };
}

/** Most SOAP clients read this before the first call. Every operation in the profile is described. */
export function renderWsdl(soap, address) {
  const names = Object.keys(soap.operations);
  const ns = escapeXml(soap.namespace);
  const element = (name, fields) => `<xs:element name="${name}"><xs:complexType><xs:sequence>${fields.map((f) => `<xs:element minOccurs="0" name="${f}" type="xs:string"/>`).join('')}</xs:sequence></xs:complexType></xs:element>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<wsdl:definitions name="PardakhtLab" targetNamespace="${ns}" xmlns:tns="${ns}" xmlns:wsdl="http://schemas.xmlsoap.org/wsdl/" xmlns:soap="http://schemas.xmlsoap.org/wsdl/soap/" xmlns:xs="http://www.w3.org/2001/XMLSchema">
<wsdl:types><xs:schema elementFormDefault="unqualified" targetNamespace="${ns}">${names.map((n) => element(n, soap.operations[n]) + element(`${n}Response`, ['return'])).join('')}</xs:schema></wsdl:types>
${names.map((n) => `<wsdl:message name="${n}"><wsdl:part name="parameters" element="tns:${n}"/></wsdl:message><wsdl:message name="${n}Response"><wsdl:part name="parameters" element="tns:${n}Response"/></wsdl:message>`).join('')}
<wsdl:portType name="Gateway">${names.map((n) => `<wsdl:operation name="${n}"><wsdl:input message="tns:${n}"/><wsdl:output message="tns:${n}Response"/></wsdl:operation>`).join('')}</wsdl:portType>
<wsdl:binding name="GatewayBinding" type="tns:Gateway"><soap:binding style="document" transport="http://schemas.xmlsoap.org/soap/http"/>${names.map((n) => `<wsdl:operation name="${n}"><soap:operation soapAction="" style="document"/><wsdl:input><soap:body use="literal"/></wsdl:input><wsdl:output><soap:body use="literal"/></wsdl:output></wsdl:operation>`).join('')}</wsdl:binding>
<wsdl:service name="GatewayService"><wsdl:port name="GatewayPort" binding="tns:GatewayBinding"><soap:address location="${escapeXml(address)}"/></wsdl:port></wsdl:service>
</wsdl:definitions>`;
}

/** Sign a webhook body as the profile describes, for example Stripe's "t=…,v1=…". */
export function signWebhook({ algorithm = 'sha256', encoding = 'hex', signed = '{{body}}', value = '{{signature}}' }, secret, body, now = Date.now()) {
  const timestamp = String(Math.floor(now / 1000));
  // Function replacements: a body may contain "$&", which has a meaning in a replacement string.
  const payload = signed.replace('{{timestamp}}', () => timestamp).replace('{{body}}', () => body);
  const signature = createHmac(algorithm, secret).update(payload).digest(encoding);
  return value.replace('{{timestamp}}', () => timestamp).replace('{{signature}}', () => signature);
}
