const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { transformSync } = require('esbuild');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

function renderLogin(failure) {
  const state = [];
  let cursor, tree;
  const hooks = { ...React, useState(initial) {
    const i = cursor++;
    if (!(i in state)) state[i] = initial;
    return [state[i], value => { state[i] = value; }];
  } };
  const reject = async () => { throw failure; };
  const stubs = {
    react: hooks,
    'react-router-dom': { Link: 'a', useNavigate: () => () => {} },
    'lucide-react': { Leaf: 'span', Sparkles: 'span', ArrowRight: 'span' },
    '../context/AuthContext': { useAuth: () => ({ login: reject, demoLogin: reject }) },
    '../utils/authErrorMessage': require('../src/utils/authErrorMessage.js'),
  };
  const file = path.join(__dirname, '../src/pages/Login.jsx');
  const { code } = transformSync(fs.readFileSync(file, 'utf8'), { loader: 'jsx', format: 'cjs' });
  const mod = { exports: {} };
  new Function('module', 'require', code)(mod, id => stubs[id] || require(id));
  function render() { cursor = 0; tree = mod.exports.default(); }
  function find(node, type) {
    if (Array.isArray(node)) return node.map(n => find(n, type)).find(Boolean);
    if (!React.isValidElement(node)) return null;
    if (node.type === type) return node;
    return find(node.props.children, type);
  }
  render();
  return { find: type => find(tree, type), render, markup: () => renderToStaticMarkup(tree) };
}

test('login renders a message when the API error is an object', async () => {
  const ui = renderLogin({ response: { data: { error: { message: 'Service unavailable', code: 'TEMP' } } } });
  await ui.find('form').props.onSubmit({ preventDefault() {} });
  ui.render();
  assert.match(ui.markup(), /Service unavailable/);
});

test('login handles unrenderable error payloads and preserves string messages', async () => {
  for (const [error, expected] of [[{ details: ['invalid'] }, 'Login failed'],
    ['Invalid credentials', 'Invalid credentials']]) {
    const ui = renderLogin({ response: { data: { error } } });
    await ui.find('form').props.onSubmit({ preventDefault() {} });
    ui.render();
    assert.ok(ui.markup().includes(expected));
  }
});

test('login links to the public sample view without calling demo login', () => {
  const ui = renderLogin(new Error('No authentication should be attempted'));
  assert.equal(ui.find('a').props.to, '/demo');
});
