// Build step: writes /licenses.txt, the license text of every library that
// ends up in the site. MIT, BSD and Apache code may be shipped only with its
// notice, and the minifier strips those out of the bundles.
import { readFileSync, readdirSync } from 'node:fs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const apache = () => read('node_modules/web-worker/LICENSE');
const MIT = `Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

// These packages name their license but leave its text out of the download.
const NO_FILE = {
  lerc: () => `Copyright 2015-2021 Esri\nhttp://github.com/Esri/lerc/\n\n${apache()}`,
  'murmurhash-js': () => `Copyright (c) 2011 Gary Court\n\n${MIT}`,
};

export function licenseText() {
  const found = new Map();
  const visit = (name) => {
    if (found.has(name)) return;
    const pkg = JSON.parse(read(`node_modules/${name}/package.json`));
    const files = readdirSync(new URL(`node_modules/${name}`, import.meta.url)).filter((f) => /^(licen[cs]e|copying|notice)/i.test(f));
    if (!files.length && !NO_FILE[name]) throw new Error(`${name} has no license file: add its text to licenses.js`);
    const text = files.length ? files.map((f) => read(`node_modules/${name}/${f}`).trim()).join('\n\n') : NO_FILE[name]();
    found.set(name, `${name} ${pkg.version} (${pkg.license})\n\n${text.trim()}`);
    Object.keys(pkg.dependencies || {}).forEach(visit);
  };
  Object.keys(JSON.parse(read('package.json')).dependencies).forEach(visit);
  const rule = `\n\n${'='.repeat(78)}\n\n`;
  return `Sound Labs is built with these open source libraries.${rule}${[...found.values()].join(rule)}\n`;
}

export const licenses = () => ({
  name: 'licenses',
  configureServer(server) {
    server.middlewares.use('/licenses.txt', (_req, res) => {
      res.setHeader('content-type', 'text/plain; charset=utf-8');
      res.end(licenseText());
    });
  },
  generateBundle() {
    if (this.environment && this.environment.name !== 'client') return;
    this.emitFile({ type: 'asset', fileName: 'licenses.txt', source: licenseText() });
  },
});
