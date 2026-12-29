const { test } = require('node:test');
const assert = require('node:assert/strict');

test('Vercel builds require an explicit API base while local development remains unchanged', async () => {
  const { default: config } = await import('../vite.config.js');
  const oldVercel = process.env.VERCEL;
  const oldBase = process.env.VITE_API_BASE_URL;
  try {
    process.env.VERCEL = '1';
    delete process.env.VITE_API_BASE_URL;
    assert.throws(() => config({ command: 'build' }), /VITE_API_BASE_URL/);
    assert.equal(config({ command: 'serve' }).server.proxy['/api'].changeOrigin, true);
    process.env.VITE_API_BASE_URL = 'https://api.example.com';
    assert.ok(config({ command: 'build' }).plugins);
    delete process.env.VERCEL;
    delete process.env.VITE_API_BASE_URL;
    assert.ok(config({ command: 'build' }).plugins);
  } finally {
    if (oldVercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = oldVercel;
    if (oldBase === undefined) delete process.env.VITE_API_BASE_URL;
    else process.env.VITE_API_BASE_URL = oldBase;
  }
});
