const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');

// Exercise the configured SPA fallback without requiring a Vercel deployment.
for (const [name, configPath] of [
  ['frontend root', path.join(__dirname, '../vercel.json')],
  ['repository root', path.join(__dirname, '../../vercel.json')],
]) {
  test(`${name} serves the SPA for direct and refreshed /demo requests`, async () => {
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
    const rewrite = config.rewrites.find(rule => new RegExp('^' + rule.source + '$').test('/demo'));
    assert.equal(rewrite?.destination, '/index.html');
    const server = http.createServer((req, res) => {
      const pathname = new URL(req.url, 'http://localhost').pathname;
      const rule = config.rewrites.find(item => new RegExp('^' + item.source + '$').test(pathname));
      if (rule?.destination !== '/index.html') { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': 'text/html' }).end(html);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const url = `http://127.0.0.1:${server.address().port}/demo`;
      for (let navigation = 0; navigation < 2; navigation += 1) {
        const response = await fetch(url);
        assert.equal(response.status, 200);
        assert.match(await response.text(), /id="root"/);
      }
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });
}
