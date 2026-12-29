import React, { useMemo, useState } from 'react';
import { Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import Layout from '../components/Layout';
import { AuthContext } from '../context/AuthContext';
import api from '../services/api';
import {
  defaultDemoPeriod,
  demoOrganization,
  demoUser,
  handleDemoApiRequest,
} from '../data/demoSample';

const LEGACY_SECTION_ROUTES = {
  overview: '/demo',
  invoices: '/demo/activities',
  analytics: '/demo/analytics',
  recommendations: '/demo/recommendations',
  optimizer: '/demo/recommendations',
};

export default function DemoMode() {
  api.setDemoHandler?.(handleDemoApiRequest);
  const [selectedPeriod, setSelectedPeriodState] = useState(defaultDemoPeriod);
  const [params] = useSearchParams();
  const navigate = useNavigate();

  const legacySection = (params.get('section') || '').trim().toLowerCase();
  const legacyTarget = legacySection ? LEGACY_SECTION_ROUTES[legacySection] : null;

  const authValue = useMemo(
    () => ({
      isDemo: true,
      basePath: '/demo',
      user: demoUser,
      organization: demoOrganization,
      setOrganization: () => {},
      selectedPeriod,
      setSelectedPeriod: (nextPeriod) => {
        if (typeof nextPeriod === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(nextPeriod)) {
          setSelectedPeriodState(nextPeriod);
        }
      },
      loading: false,
      sessionError: false,
      forgetSession: () => navigate('/login'),
      login: async () => {
        throw new Error('Demo mode is read-only');
      },
      register: async () => {
        throw new Error('Demo mode is read-only');
      },
      demoLogin: async () => {
        throw new Error('Demo mode is read-only');
      },
      logout: () => navigate('/login'),
      refreshSession: async () => {},
    }),
    [selectedPeriod, navigate]
  );

  if (legacyTarget && legacyTarget !== '/demo') {
    return <Navigate to={legacyTarget} replace />;
  }

  return (
    <AuthContext.Provider value={authValue}>
      <Layout />
    </AuthContext.Provider>
  );
}
