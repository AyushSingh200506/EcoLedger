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

test('login and demo render a message when the API error is an object', async () => {
  for (const action of ['form', 'button']) {
    const ui = renderLogin({ response: { data: { error: { message: 'Service unavailable', code: 'TEMP' } } } });
    const element = ui.find(action);
    if (action === 'form') await element.props.onSubmit({ preventDefault() {} });
    else await element.props.onClick();
    ui.render();
    assert.match(ui.markup(), /Service unavailable/);
  }
});

test('login and demo handle unrenderable error payloads and preserve string messages', async () => {
  for (const [error, expected] of [[{ details: ['invalid'] }, 'Failed to launch demo'],
    ['Demo account is not initialized', 'Demo account is not initialized']]) {
    const ui = renderLogin({ response: { data: { error } } });
    await ui.find('button').props.onClick();
    ui.render();
    assert.ok(ui.markup().includes(expected));
  }
});
