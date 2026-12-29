// Run with node --test tests/pr01-session-continuity.test.cjs from frontend.
// Tests real api.js interceptors + AuthContext.jsx silent reload recovery and single-flight refresh.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { transformSync } = require('esbuild');
const React = require('react');

const tick = () => new Promise((resolve) => setImmediate(resolve));

function createStorage(initial = []) {
  const map = new Map(initial);
  return {
    map,
    api: {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: (k) => map.delete(k),
    },
  };
}

function loadApiModule(handler, storageApi, apiBaseUrl) {
  const reqHandlers = [];
  const resSuccess = [];
  const resError = [];
  let createdConfig = null;

  const instance = function requestExecutor(config) {
    const reqCfg = { headers: {}, ...config };
    for (const fn of reqHandlers) fn(reqCfg);
    return Promise.resolve(handler(reqCfg)).then(
      (res) => {
        for (const fn of resSuccess) res = fn(res);
        return res;
      },
      async (err) => {
        let curErr = err;
        if (curErr && typeof curErr === 'object' && !curErr.config) {
          curErr.config = reqCfg;
        }
        for (const fn of resError) {
          try {
            return await fn(curErr);
          } catch (nextErr) {
            curErr = nextErr;
          }
        }
        throw curErr;
      }
    );
  };
  instance.post = (url, data, config = {}) => instance({ method: 'post', url, data, ...config });
  instance.get = (url, config = {}) => instance({ method: 'get', url, ...config });
  instance.interceptors = {
    request: { use: (fn) => reqHandlers.push(fn) },
    response: { use: (ok, bad) => { if (ok) resSuccess.push(ok); if (bad) resError.push(bad); } },
  };

  const mockAxios = {
    create: (cfg) => {
      createdConfig = cfg;
      return instance;
    },
  };

  const file = path.join(__dirname, '../src/services/api.js');
  const { code } = transformSync(fs.readFileSync(file, 'utf8'), {
    loader: 'js', format: 'cjs', sourcefile: file,
    define: { 'import.meta.env': JSON.stringify({ VITE_API_BASE_URL: apiBaseUrl }) },
  });
  const mod = { exports: {} };
  const fn = new Function('module', 'require', 'localStorage', 'window', code);
  const fakeWindow = { location: { href: '/dashboard' } };
  fn(mod, (id) => (id === 'axios' ? mockAxios : require(id)), storageApi, fakeWindow);
  return { api: mod.exports.default, createdConfig, fakeWindow };
}

test('API base URL defaults to the Vite proxy and accepts a production URL without duplicate slashes', () => {
  const storage = createStorage();
  const local = loadApiModule(() => ({}), storage.api);
  const production = loadApiModule(() => ({}), storage.api, 'https://api.example.com/api/v1///');
  assert.equal(local.createdConfig.baseURL, '/api/v1');
  assert.equal(production.createdConfig.baseURL, 'https://api.example.com/api/v1');
  assert.equal(production.createdConfig.withCredentials, true);
  assert.equal(production.createdConfig.timeout, 30000);
  const axios = require('axios');
  assert.equal(axios.getUri({ baseURL: production.createdConfig.baseURL, url: '/auth/refresh' }),
    'https://api.example.com/api/v1/auth/refresh');
  assert.equal(axios.getUri({ baseURL: production.createdConfig.baseURL, url: '/auth/login' }),
    'https://api.example.com/api/v1/auth/login');
  assert.equal(axios.getUri({ baseURL: local.createdConfig.baseURL, url: '/auth/demo' }),
    '/api/v1/auth/demo');
});

test('refresh uses the full API prefix for a configured backend origin', async () => {
  const axios = require('axios');
  for (const configured of ['https://api.example.com/', 'https://api.example.com/api/']) {
    const calls = [];
    const { api, createdConfig } = loadApiModule(config => {
      calls.push(config);
      return { data: { accessToken: 'fixture-token' } };
    }, createStorage().api, configured);
    await api.refreshAccessToken();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].withCredentials, true);
    assert.equal(axios.getUri({ baseURL: createdConfig.baseURL, url: calls[0].url }),
      'https://api.example.com/api/v1/auth/refresh');
  }
});

function mountAuthProvider(apiClient, storageApi) {
  const state = [];
  const effects = [];
  let cursor;
  let effectIdx;
  let tree;
  const hooks = {
    ...React,
    useState(initial) {
      const i = cursor++;
      if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial;
      return [state[i], (next) => { state[i] = typeof next === 'function' ? next(state[i]) : next; }];
    },
    useEffect(run, deps) {
      const i = effectIdx++;
      const prev = effects[i];
      if (prev && deps && deps.every((d, k) => Object.is(d, prev.deps[k]))) return;
      effects[i] = { run, deps };
    },
  };
  const file = path.join(__dirname, '../src/context/AuthContext.jsx');
  const { code } = transformSync(fs.readFileSync(file, 'utf8'), { loader: 'jsx', format: 'cjs', sourcefile: file });
  const mod = { exports: {} };
  const loader = new Function('module', 'require', 'localStorage', code);
  loader(mod, (id) => {
    if (id === 'react') return hooks;
    if (id === '../services/api') return apiClient;
    return require(id);
  }, storageApi);

  const AuthProvider = mod.exports.AuthProvider;
  function render() {
    cursor = effectIdx = 0;
    tree = AuthProvider({});
    for (const ef of effects) {
      if (ef.run) {
        ef.run();
        ef.run = null;
      }
    }
  }
  render();
  return {
    render,
    async flush() {
      for (let i = 0; i < 6; i += 1) {
        await tick();
      }
      render();
    },
    value: () => tree.props.value,
  };
}

test('api.js sends credentials, deduplicates concurrent 401 refresh requests, retries queued calls, and keeps tokens out of localStorage', async () => {
  const storage = createStorage();
  let refreshCount = 0;
  let currentToken = 'expired-access-1';
  const calls = [];

  const { api, createdConfig } = loadApiModule(async (cfg) => {
    calls.push({ url: cfg.url, auth: cfg.headers?.Authorization, withCredentials: cfg.withCredentials });
    if (cfg.url === '/auth/refresh') {
      refreshCount += 1;
      await tick();
      return { data: { accessToken: 'fresh-access-2', refreshToken: 'rotated-cookie-ignored' } };
    }
    if (cfg.headers?.Authorization === 'Bearer fresh-access-2') {
      return { data: { ok: true, url: cfg.url } };
    }
    throw { response: { status: 401 }, config: cfg };
  }, storage.api);

  assert.equal(createdConfig.withCredentials, true);
  api.setAccessToken(currentToken);

  const [r1, r2, r3] = await Promise.all([
    api.get('/calculations/summary'),
    api.get('/recommendations'),
    api.get('/activities'),
  ]);

  assert.equal(refreshCount, 1);
  assert.equal(r1.data.ok, true);
  assert.equal(r2.data.ok, true);
  assert.equal(r3.data.ok, true);
  assert.equal(api.getAccessToken(), 'fresh-access-2');
  assert.equal(storage.map.has('ecoledger_token'), false);
  assert.ok(![...storage.map.values()].some((v) => v.includes('access') || v.includes('rotated')));
});

test('api.js clears memory token and invokes unauthorized handler when refresh rejects 401', async () => {
  const storage = createStorage([['ecoledger_session_hint', '1']]);
  let unauthorizedCalled = 0;

  const { api } = loadApiModule(async (cfg) => {
    if (cfg.url === '/auth/refresh') {
      throw { response: { status: 401 }, config: cfg };
    }
    throw { response: { status: 401 }, config: cfg };
  }, storage.api);

  api.setAccessToken('expired-access');
  api.setOnUnauthorized(() => { unauthorizedCalled += 1; });

  await assert.rejects(api.get('/activities'), (err) => err?.response?.status === 401);
  assert.equal(api.getAccessToken(), null);
  assert.equal(unauthorizedCalled, 1);
  assert.equal(storage.map.has('ecoledger_session_hint'), false);
});

test('AuthContext recovers authenticated session across page reload via refresh cookie without localStorage tokens', async () => {
  const storage = createStorage([['ecoledger_session_hint', '1']]);
  const { api } = loadApiModule(async (cfg) => {
    if (cfg.url === '/auth/refresh') {
      return { data: { accessToken: 'reloaded-access', refreshToken: 'cookie-only' } };
    }
    if (cfg.url === '/auth/me') {
      assert.equal(cfg.headers.Authorization, 'Bearer reloaded-access');
      return {
        data: {
          user: { id: 'u1', role: 'owner', organizationId: 'org1' },
          organization: { _id: 'org1', name: 'Reload Works' },
          latestPeriod: '2026-10',
        },
      };
    }
    if (cfg.url === '/auth/logout') {
      return { data: { message: 'Logged out successfully' } };
    }
    throw new Error(`Unexpected URL ${cfg.url}`);
  }, storage.api);

  // Fresh reload starts with empty accessToken in memory and no token in localStorage
  assert.equal(api.getAccessToken(), null);
  const ctx = mountAuthProvider(api, storage.api);
  await ctx.flush();

  assert.equal(ctx.value().loading, false);
  assert.equal(ctx.value().sessionError, false);
  assert.equal(ctx.value().user?.id, 'u1');
  assert.equal(ctx.value().selectedPeriod, '2026-10');
  assert.equal(api.getAccessToken(), 'reloaded-access');
  assert.equal(storage.map.has('ecoledger_token'), false);

  // Logout clears memory token & session hint
  await ctx.value().logout();
  ctx.render();
  assert.equal(ctx.value().user, null);
  assert.equal(api.getAccessToken(), null);
  assert.equal(storage.map.has('ecoledger_session_hint'), false);
});

test('AuthContext leaves anonymous user unauthenticated cleanly on reload 401 and sets sessionError on offline reload when hint present', async () => {
  // 1. Expired/missing refresh cookie -> clean unauthenticated state (no sessionError blocking login)
  const storage401 = createStorage([['ecoledger_session_hint', '1']]);
  const api401 = loadApiModule(async () => {
    throw { response: { status: 401 } };
  }, storage401.api).api;
  const ctx401 = mountAuthProvider(api401, storage401.api);
  await ctx401.flush();
  assert.equal(ctx401.value().loading, false);
  assert.equal(ctx401.value().user, null);
  assert.equal(ctx401.value().sessionError, false);
  assert.equal(storage401.map.has('ecoledger_session_hint'), false);

  // 2. Network/503 outage during reload with prior session hint -> recoverable sessionError preserved
  const storageOffline = createStorage([['ecoledger_session_hint', '1']]);
  const apiOffline = loadApiModule(async () => {
    throw new Error('Network unreachable');
  }, storageOffline.api).api;
  const ctxOffline = mountAuthProvider(apiOffline, storageOffline.api);
  await ctxOffline.flush();
  assert.equal(ctxOffline.value().loading, false);
  assert.equal(ctxOffline.value().user, null);
  assert.equal(ctxOffline.value().sessionError, true);
  assert.equal(storageOffline.map.get('ecoledger_session_hint'), '1');
});

test('api.js ignores stale 401s from a superseded session without refreshing or clearing active session', async () => {
  const storage = createStorage();
  let refreshCount = 0;
  let unauthorizedCount = 0;
  let releaseStale;
  const staleGate = new Promise((resolve) => { releaseStale = resolve; });

  const { api } = loadApiModule(async (cfg) => {
    if (cfg.url === '/auth/refresh') {
      refreshCount += 1;
      return { data: { accessToken: 'unexpected-refresh' } };
    }
    if (cfg.url === '/slow-session-a') {
      await staleGate;
      throw { response: { status: 401 }, config: cfg };
    }
    return { data: { ok: true } };
  }, storage.api);

  api.setOnUnauthorized(() => { unauthorizedCount += 1; });
  api.setAccessToken('session-a-token');
  const staleReq = api.get('/slow-session-a');

  // Switch to session B before session A's request returns 401
  api.setAccessToken(null);
  api.setAccessToken('session-b-token');
  releaseStale();

  await assert.rejects(staleReq, (err) => err?.response?.status === 401);
  assert.equal(refreshCount, 0);
  assert.equal(unauthorizedCount, 0);
  assert.equal(api.getAccessToken(), 'session-b-token');
});

test('PR04.1: delayed loadSession 400/503 failure cannot clear a newer demoLogin or login session', async () => {
  const storage = createStorage();
  let rejectInitialRefresh;
  const { api } = loadApiModule(async (cfg) => {
    if (cfg.url === '/auth/refresh') {
      return new Promise((_, reject) => {
        rejectInitialRefresh = reject;
      });
    }
    if (cfg.url === '/auth/demo') {
      return {
        data: {
          accessToken: 'demo-access-token',
          refreshToken: 'cookie',
          user: { id: 'demo-user', name: 'Ayush Singh', role: 'owner', organizationId: 'demo-org' },
          organization: { _id: 'demo-org', name: 'ABC Manufacturing Pvt. Ltd.' },
          latestPeriod: '2026-11',
        },
      };
    }
    throw new Error(`Unexpected request ${cfg.url}`);
  }, storage.api);

  // Mount triggers initial loadSession() whose /auth/refresh stays pending
  const ctx = mountAuthProvider(api, storage.api);
  assert.equal(ctx.value().loading, true);

  // User clicks Try Demo Company while initial /auth/refresh is still in flight
  await ctx.value().demoLogin();
  ctx.render();
  assert.equal(ctx.value().loading, false);
  assert.equal(ctx.value().sessionError, false);
  assert.equal(ctx.value().user?.id, 'demo-user');
  assert.equal(ctx.value().organization?.name, 'ABC Manufacturing Pvt. Ltd.');
  assert.equal(api.getAccessToken(), 'demo-access-token');
  assert.equal(storage.map.get('ecoledger_session_hint'), '1');

  // Now the stale initial /auth/refresh rejects with 400 (anonymous cookie missing)
  rejectInitialRefresh({ response: { status: 400 }, config: { url: '/auth/refresh' } });
  await ctx.flush();

  // Authenticated demo session must remain intact
  assert.equal(ctx.value().loading, false);
  assert.equal(ctx.value().sessionError, false);
  assert.equal(ctx.value().user?.id, 'demo-user');
  assert.equal(ctx.value().organization?.name, 'ABC Manufacturing Pvt. Ltd.');
  assert.equal(api.getAccessToken(), 'demo-access-token');
  assert.equal(storage.map.get('ecoledger_session_hint'), '1');
});

test('PR04.1: delayed loadSession success or 503 cannot resurrect after logout or clobber rapid login/logout/login', async () => {
  const storage = createStorage();
  let resolveInitialMe;
  let step = 0;

  const { api } = loadApiModule(async (cfg) => {
    if (cfg.url === '/auth/refresh') {
      return { data: { accessToken: 'initial-refreshed-token' } };
    }
    if (cfg.url === '/auth/me') {
      return new Promise((resolve) => {
        resolveInitialMe = resolve;
      });
    }
    if (cfg.url === '/auth/login') {
      step += 1;
      return {
        data: {
          accessToken: `login-token-${step}`,
          user: { id: `user-${step}`, role: 'owner', organizationId: `org-${step}` },
          organization: { _id: `org-${step}`, name: `Org ${step}` },
          latestPeriod: '2026-11',
        },
      };
    }
    if (cfg.url === '/auth/logout') {
      return { data: { message: 'Logged out' } };
    }
    throw new Error(`Unexpected ${cfg.url}`);
  }, storage.api);

  // Mount starts loadSession -> /auth/refresh resolves, /auth/me hangs
  const ctx = mountAuthProvider(api, storage.api);
  await tick();
  await tick();

  // Rapid login -> logout -> login while initial /auth/me is still pending
  await ctx.value().login('u1@example.test', 'StrongPassword!123');
  await ctx.value().logout();
  await ctx.value().login('u2@example.test', 'StrongPassword!123');
  ctx.render();
  assert.equal(ctx.value().user?.id, 'user-2');
  assert.equal(api.getAccessToken(), 'login-token-2');

  // Stale initial /auth/me resolves later — must NOT overwrite user-2 or login-token-2
  resolveInitialMe({
    data: {
      user: { id: 'stale-user', role: 'owner', organizationId: 'stale-org' },
      organization: { _id: 'stale-org', name: 'Stale Org' },
      latestPeriod: '2026-09',
    },
  });
  await ctx.flush();

  assert.equal(ctx.value().user?.id, 'user-2');
  assert.equal(ctx.value().organization?._id, 'org-2');
  assert.equal(api.getAccessToken(), 'login-token-2');

  // Also verify logout clears everything cleanly even after prior rapid transitions
  await ctx.value().logout();
  ctx.render();
  assert.equal(ctx.value().user, null);
  assert.equal(api.getAccessToken(), null);
  assert.equal(storage.map.has('ecoledger_session_hint'), false);
});
