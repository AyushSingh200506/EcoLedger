import React, { createContext, useContext, useEffect, useState } from 'react';
import api from '../services/api';

export const AuthContext = createContext(null);

const PERIOD_STORAGE_KEY = (orgId) => (orgId ? `ecoledger_period_${orgId}` : null);
const isValidPeriod = (value) => typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);

function getSavedPeriod(orgId) {
  const key = PERIOD_STORAGE_KEY(orgId);
  if (!key) return null;
  const saved = localStorage.getItem(key);
  return isValidPeriod(saved) ? saved : null;
}

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [organization, setOrganization] = useState(null);
  const [selectedPeriod, setSelectedPeriodState] = useState(new Date().toISOString().slice(0, 7));
  const [loading, setLoading] = useState(true);
  const [sessionError, setSessionError] = useState(false);
  const [authGenRef] = useState(() => ({ current: 0 }));

  const applySessionPeriod = (data) => {
    const orgId = data?.organization?._id || data?.user?.organizationId;
    const saved = getSavedPeriod(orgId);
    if (saved) {
      setSelectedPeriodState(saved);
      return;
    }
    if (isValidPeriod(data?.latestPeriod)) {
      setSelectedPeriodState(data.latestPeriod);
      return;
    }
    setSelectedPeriodState(new Date().toISOString().slice(0, 7));
  };

  const setSelectedPeriod = (nextPeriod, options = { manual: true }) => {
    if (!nextPeriod || !isValidPeriod(nextPeriod)) return;
    setSelectedPeriodState(nextPeriod);
    const orgId = organization?._id || user?.organizationId;
    const key = PERIOD_STORAGE_KEY(orgId);
    if (key && options?.manual !== false) {
      localStorage.setItem(key, nextPeriod);
    }
  };

  const loadSession = async () => {
    const gen = ++authGenRef.current;
    setLoading(true);
    setSessionError(false);
    let token = api.getAccessToken?.() || localStorage.getItem('ecoledger_token');
    if (!token && typeof api.refreshAccessToken === 'function') {
      try {
        token = await api.refreshAccessToken();
      } catch (refreshErr) {
        if (gen !== authGenRef.current) return;
        const st = refreshErr?.response?.status;
        const hadHint = localStorage.getItem('ecoledger_session_hint') === '1';
        if ([400, 401, 403].includes(st) || !hadHint) {
          api.setAccessToken?.(null);
          localStorage.removeItem('ecoledger_token');
          localStorage.removeItem('ecoledger_session_hint');
          setUser(null);
          setOrganization(null);
        } else {
          setSessionError(true);
        }
        setLoading(false);
        return;
      }
    }
    if (gen !== authGenRef.current) return;
    if (!token) {
      setLoading(false);
      return;
    }
    try {
      const { data } = await api.get('/auth/me');
      if (gen !== authGenRef.current) return;
      api.setAccessToken?.(token);
      localStorage.removeItem('ecoledger_token');
      localStorage.setItem('ecoledger_session_hint', '1');
      setUser(data.user);
      setOrganization(data.organization);
      applySessionPeriod(data);
    } catch (err) {
      if (gen !== authGenRef.current) return;
      if ([401, 403].includes(err.response?.status)) {
        api.setAccessToken?.(null);
        localStorage.removeItem('ecoledger_token');
        localStorage.removeItem('ecoledger_session_hint');
        setUser(null);
        setOrganization(null);
      } else {
        setSessionError(true);
      }
    } finally {
      if (gen === authGenRef.current) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    api.setOnUnauthorized?.(() => {
      forgetSession();
    });
    loadSession();
  }, []);

  const applyAuthenticatedSession = (data) => {
    api.setAccessToken?.(data.accessToken);
    localStorage.removeItem('ecoledger_token');
    localStorage.setItem('ecoledger_session_hint', '1');
    setSessionError(false);
    setLoading(false);
    setUser(data.user);
    setOrganization(data.organization);
    applySessionPeriod(data);
  };

  const login = async (email, password) => {
    const gen = ++authGenRef.current;
    const { data } = await api.post('/auth/login', { email, password });
    if (gen === authGenRef.current) {
      applyAuthenticatedSession(data);
    }
    return data;
  };

  const register = async (payload) => {
    const gen = ++authGenRef.current;
    const { data } = await api.post('/auth/register', payload);
    if (gen === authGenRef.current) {
      applyAuthenticatedSession(data);
    }
    return data;
  };

  const demoLogin = async () => {
    const gen = ++authGenRef.current;
    const { data } = await api.post('/auth/demo');
    if (gen === authGenRef.current) {
      applyAuthenticatedSession(data);
    }
    return data;
  };

  const forgetSession = () => {
    authGenRef.current += 1;
    localStorage.removeItem('ecoledger_token');
    localStorage.removeItem('ecoledger_session_hint');
    api.setAccessToken?.(null);
    setSessionError(false);
    setLoading(false);
    setUser(null);
    setOrganization(null);
  };

  const logout = async () => {
    const gen = ++authGenRef.current;
    try {
      if (!api.getAccessToken?.() && typeof api.refreshAccessToken === 'function') {
        await api.refreshAccessToken().catch(() => {});
      }
      await api.post('/auth/logout');
    } catch (err) {
      if (err?.response?.status === 401 && typeof api.refreshAccessToken === 'function') {
        try {
          await api.refreshAccessToken();
          await api.post('/auth/logout');
        } catch {
          // ignore
        }
      }
    }
    if (gen === authGenRef.current) {
      forgetSession();
    }
  };

  return (
    <AuthContext.Provider
      value={{
        isDemo: false,
        basePath: '',
        user,
        organization,
        setOrganization,
        selectedPeriod,
        setSelectedPeriod,
        loading,
        sessionError,
        forgetSession,
        login,
        register,
        demoLogin,
        logout,
        refreshSession: loadSession,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}
