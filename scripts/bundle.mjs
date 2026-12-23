// Lay the project out as a Radical Hub bundle in dist/hub, ready for `hub pack --dir dist/hub`.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const out = `${root}dist/hub`;
const source = `${out}/variants/main/source`;

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(source, { recursive: true });
fs.cpSync(`${root}hub`, out, { recursive: true });
fs.copyFileSync(`${root}README.md`, `${out}/README.md`);
for (const name of ['server.mjs', 'package.json', 'lib', 'profiles']) fs.cpSync(`${root}${name}`, `${source}/${name}`, { recursive: true });

const version = JSON.parse(fs.readFileSync(`${root}package.json`, 'utf8')).version;
if (JSON.parse(fs.readFileSync(`${root}hub/hub.json`, 'utf8')).version !== version) throw new Error('hub/hub.json and package.json have different versions');
console.log(`Bundle ${version} is in dist/hub`);
