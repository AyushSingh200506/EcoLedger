import React, { createContext, useContext, useEffect, useState } from 'react';
import api from '../services/api';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [organization, setOrganization] = useState(null);
  const [selectedPeriod, setSelectedPeriod] = useState('2026-11');
  const [loading, setLoading] = useState(true);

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
    return data;
  };

  const register = async (payload) => {
    const { data } = await api.post('/auth/register', payload);
    localStorage.setItem('ecoledger_token', data.accessToken);
    setUser(data.user);
    setOrganization(data.organization);
    return data;
  };

  const demoLogin = async () => {
    const { data } = await api.post('/auth/demo');
    localStorage.setItem('ecoledger_token', data.accessToken);
    setUser(data.user);
    setOrganization(data.organization);
    setSelectedPeriod('2026-11');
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
