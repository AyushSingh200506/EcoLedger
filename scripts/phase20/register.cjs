const assert = require('node:assert/strict');
const runner = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const active = require('./acceptance.json');
const decisions = require('./decisions.json');
const ids = new Map(Object.entries({ ...active, ...decisions }).map(([id, row]) => [row.name, id]));

// Attribute the exact esbuild output being executed to a file for Node/V8.
// Only the isolated test mirror has this generated directory.
const compiled = new Map();
function compile(file, code) {
  if (!compiled.has(file)) {
    const filename = path.resolve('generated', path.basename(file) + '.js');
    fs.writeFileSync(filename, code);
    compiled.set(file, vm.compileFunction(code,
      ['module', 'require', 'localStorage', 'setTimeout', 'clearTimeout', 'Promise'], { filename }));
  }
  return compiled.get(file);
}

async function F5(t, { page }) {
  const writes = [];
  const ui = page('Analytics', {
    get: url => Promise.resolve({ data: url.includes('/intensity') ?
      { unitsProduced: 5000, productionSource: 'capacity_assumed' } : [] }),
    put: async (url, body) => { writes.push([url, body]); return { data: {} }; },
  });
  await ui.flush();
  assert.match(ui.text(), /assum|rated capacity/i);
  assert.deepEqual(writes, [], 'Loading a capacity estimate must not submit it');
  const input = ui.inputs().find(el => el.props.type === 'number');
  assert.ok(input);
  input.props.onChange({ target: { value: '826' } });
  ui.render();
  await ui.find('form', /Update CI/).props.onSubmit({ preventDefault() {} });
  assert.deepEqual(writes, [['/organizations/me',
    { periodProduction: { period: '2026-11', unitsProduced: 826 } }]]);
}

function register(kind, fixtures) {
  const backend = kind === 'integration' ? require('./backend.cjs') : null;
  const revisions = backend?.revisions ?? { F5 };
  const seen = new Set();
  const errors = [];
  if (backend) runner.beforeEach(backend.isolate);
  if (kind === 'local') runner.beforeEach(() => fixtures().clearLocalDb());
  function test(name, original) {
    const id = ids.get(name);
    assert.ok(id && !seen.has(id), 'Unknown or repeated Phase 1 case ' + name);
    seen.add(id);
    if (decisions[id]) {
      runner.test('DECISION ' + id + ' ' + name, { skip: 'Pending explicit approval' }, original);
      return;
    }
    const revised = ['B', 'E'].includes(active[id].group);
    assert.equal(Boolean(revisions[id]), revised, 'Invalid replacement for ' + id);
    runner.test(id + ' ' + name, async t => {
      const ctx = fixtures();
      const finish = backend?.races[id] ? backend.observe(t, id, ctx.app) : null;
      if (kind === 'frontend') {
        t.after(async () => {
          await new Promise(resolve => setImmediate(resolve));
          const messages = errors.splice(0).flat().map(err => err.message);
          if (messages.length) t.diagnostic(JSON.stringify({ id, rejectedEffects: messages }));
          assert.deepEqual(messages, [], 'Unhandled component effect rejection');
        });
      }
      if (id === 'H57' || id === 'H60') {
        const handle = ctx.app.handle;
        const statuses = [];
        t.mock.method(ctx.app, 'handle', function (req, res, next) {
          res.once('finish', () => statuses.push(res.statusCode));
          return handle.call(this, req, res, next);
        });
        t.after(async () => {
          if (id === 'H60') {
            assert.deepEqual(statuses, [500], 'Unexpected storage failure response');
          } else if ([403, 409].includes(statuses.at(-1))) {
            const evidence = await ctx.Document.findOne({ organizationId: ctx.org.id });
            assert.equal(evidence.verificationStatus, 'verified');
            assert.ok(await ctx.Activity.exists({ _id: evidence.linkedActivityId, documentId: evidence.id }));
          }
        });
      }
      try {
        if (revised) await revisions[id](t, ctx);
        else await original(t);
      } finally {
        if (finish) finish();
      }
    });
  }
  return { test, before: runner.before, beforeEach: runner.beforeEach, errors, compile };
}

module.exports = { register };
