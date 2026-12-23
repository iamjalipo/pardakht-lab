// Lay the project out as a Radical Hub bundle in dist/hub, ready for `hub pack --dir dist/hub`.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const out = `${root}dist/hub`;
const source = `${out}/variants/main/source`;

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(source, { recursive: true });
fs.cpSync(`${root}hub`, out, { recursive: true });
// Links that work on GitHub have to be absolute, or point into the bundle, on the Hub.
const readme = fs.readFileSync(`${root}README.en.md`, 'utf8')
  .replaceAll('](hub/media/', '](media/')
  .replace(/\]\((?!https?:|media\/|#)/g, '](https://github.com/iamjalipo/pardakht-lab/blob/main/');
fs.writeFileSync(`${out}/README.md`, readme);
for (const name of ['server.mjs', 'package.json', 'LICENSE', 'lib', 'profiles']) fs.cpSync(`${root}${name}`, `${source}/${name}`, { recursive: true });

const version = JSON.parse(fs.readFileSync(`${root}package.json`, 'utf8')).version;
if (JSON.parse(fs.readFileSync(`${root}hub/hub.json`, 'utf8')).version !== version) throw new Error('hub/hub.json and package.json have different versions');
console.log(`Bundle ${version} is in dist/hub`);
