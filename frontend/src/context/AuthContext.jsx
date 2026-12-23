import React, { createContext, useContext, useEffect, useState } from 'react';
import api from '../services/api';

const AuthContext = createContext(null);

const PERIOD_STORAGE_KEY = (orgId) => (orgId ? `ecoledger_period_${orgId}` : null);
const isValidPeriod = (value) => typeof value === 'string' && /^\d{4}-\d{2}$/.test(value);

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
    const token = localStorage.getItem('ecoledger_token');
    if (!token) {
      setLoading(false);
      return;
    }
    try {
      const { data } = await api.get('/auth/me');
      setUser(data.user);
      setOrganization(data.organization);
      applySessionPeriod(data);
    } catch {
      localStorage.removeItem('ecoledger_token');
      setUser(null);
      setOrganization(null);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadSession();
  }, []);

  const login = async (email, password) => {
    const { data } = await api.post('/auth/login', { email, password });
    localStorage.setItem('ecoledger_token', data.accessToken);
    setUser(data.user);
    setOrganization(data.organization);
    applySessionPeriod(data);
    return data;
  };

  const register = async (payload) => {
    const { data } = await api.post('/auth/register', payload);
    localStorage.setItem('ecoledger_token', data.accessToken);
    setUser(data.user);
    setOrganization(data.organization);
    applySessionPeriod(data);
    return data;
  };

  const demoLogin = async () => {
    const { data } = await api.post('/auth/demo');
    localStorage.setItem('ecoledger_token', data.accessToken);
    setUser(data.user);
    setOrganization(data.organization);
    applySessionPeriod(data);
    return data;
  };

  const logout = async () => {
    try {
      await api.post('/auth/logout');
    } catch {
      // ignore
    }
    localStorage.removeItem('ecoledger_token');
    setUser(null);
    setOrganization(null);
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        organization,
        setOrganization,
        selectedPeriod,
        setSelectedPeriod,
        loading,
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
