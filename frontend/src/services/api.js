import axios from 'axios';

function resolveApiBaseUrl(configured) {
  const base = (configured?.trim() || '/api/v1').replace(/\/+$/, '');
  if (/^https?:\/\/[^/]+$/i.test(base)) return base + '/api/v1';
  if (base.endsWith('/api')) return base + '/v1';
  return base;
}

const api = axios.create({
  baseURL: resolveApiBaseUrl(import.meta.env.VITE_API_BASE_URL),
  timeout: 30000,
  withCredentials: true,
});

let accessToken = null;
let sessionEpoch = 0;
let refreshPromise = null;
let unauthorizedHandler = null;
let demoHandler = null;

function isDemoLocation() {
  if (typeof window === 'undefined' || !window.location?.pathname) return true;
  return window.location.pathname === '/demo' || window.location.pathname.startsWith('/demo/');
}

api.setDemoHandler = (handler) => {
  demoHandler = typeof handler === 'function' ? handler : null;
};

api.setAccessToken = (token) => {
  const next = token || null;
  if (next !== accessToken) {
    sessionEpoch += 1;
    refreshPromise = null;
  }
  accessToken = next;
};
api.getAccessToken = () => accessToken;
api.setOnUnauthorized = (handler) => {
  unauthorizedHandler = typeof handler === 'function' ? handler : null;
};

api.refreshAccessToken = async () => {
  if (!refreshPromise) {
    const startedEpoch = sessionEpoch;
    refreshPromise = api
      .post('/auth/refresh', {}, { _skipAuthRetry: true, withCredentials: true })
      .then(({ data }) => {
        const nextToken = data?.accessToken || null;
        if (!nextToken) {
          throw new Error('Refresh response did not include an access token');
        }
        if (startedEpoch === sessionEpoch) {
          accessToken = nextToken;
        }
        return nextToken;
      })
      .catch((err) => {
        if (startedEpoch === sessionEpoch && [400, 401, 403].includes(err?.response?.status)) {
          accessToken = null;
        }
        throw err;
      })
      .finally(() => {
        refreshPromise = null;
      });
  }
  return refreshPromise;
};

api.interceptors.request.use((config) => {
  if (demoHandler && isDemoLocation()) {
    config.adapter = (reqConfig) => demoHandler(reqConfig);
    return config;
  }
  if (config && config._sessionEpoch === undefined) {
    config._sessionEpoch = sessionEpoch;
  }
  if (config?._skipAuthHeader) return config;
  const token = accessToken || (typeof localStorage !== 'undefined' ? localStorage.getItem('ecoledger_token') : null);
  if (token) {
    config.headers = config.headers || {};
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

api.interceptors.response.use(
  (res) => res,
  async (err) => {
    const config = err?.config || {};
    const status = err?.response?.status;
    const isAuthEndpoint = typeof config.url === 'string' && config.url.includes('/auth/');
    const sameSessionEpoch = config._sessionEpoch === undefined || config._sessionEpoch === sessionEpoch;
    if (status === 401 && err?.config && sameSessionEpoch && !isAuthEndpoint && !config._retry && !config._skipAuthRetry) {
      const failedEpoch = sessionEpoch;
      config._retry = true;
      try {
        const nextToken = await api.refreshAccessToken();
        if (failedEpoch !== sessionEpoch) {
          return Promise.reject(err);
        }
        config.headers = { ...config.headers, Authorization: `Bearer ${nextToken}` };
        return api(config);
      } catch (refreshErr) {
        if (failedEpoch === sessionEpoch && [400, 401, 403].includes(refreshErr?.response?.status)) {
          accessToken = null;
          if (typeof localStorage !== 'undefined') {
            localStorage.removeItem('ecoledger_token');
            localStorage.removeItem('ecoledger_session_hint');
          }
          if (unauthorizedHandler) {
            unauthorizedHandler();
          } else if (typeof window !== 'undefined' && window.location) {
            window.location.href = '/login';
          }
        }
        return Promise.reject(refreshErr);
      }
    }
    return Promise.reject(err);
  }
);

export default api;
