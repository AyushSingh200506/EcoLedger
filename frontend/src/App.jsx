import React from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { AuthProvider, useAuth } from './context/AuthContext';
import api from './services/api';
import Layout from './components/Layout';
import Login from './pages/Login';
import Register from './pages/Register';
import Dashboard from './pages/Dashboard';
import Activities from './pages/Activities';
import Documents from './pages/Documents';
import Analytics from './pages/Analytics';
import Recommendations from './pages/Recommendations';
import Simulator from './pages/Simulator';
import Reports from './pages/Reports';
import Passport from './pages/Passport';
import CompanyProfile from './pages/CompanyProfile';
import DemoMode from './pages/DemoMode';

function ProtectedRoute({ children }) {
  const { user, loading, sessionError, refreshSession, forgetSession } = useAuth();
  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center text-sm text-slate-500">
        Loading EcoLedger...
      </div>
    );
  }
  if (sessionError) {
    return <div className="min-h-screen flex items-center justify-center gap-4 text-sm" role="alert">
      Session service unavailable.
      <button onClick={refreshSession}>Retry</button>
      <button onClick={forgetSession}>Sign in again</button>
    </div>;
  }
  if (!user) return <Navigate to="/login" replace />;
  return children;
}

function ApplicationRoutes() {
  api.setDemoHandler?.(null);
  return (
    <AuthProvider>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="/register" element={<Register />} />
          <Route path="/passport/:token" element={<Passport />} />
          <Route
            path="/"
            element={
              <ProtectedRoute>
                <Layout />
              </ProtectedRoute>
            }
          >
            <Route index element={<Dashboard />} />
            <Route path="activities" element={<Activities />} />
            <Route path="documents" element={<Documents />} />
            <Route path="analytics" element={<Analytics />} />
            <Route path="recommendations" element={<Recommendations />} />
            <Route path="simulator" element={<Simulator />} />
            <Route path="reports" element={<Reports />} />
            <Route path="profile" element={<CompanyProfile />} />
          </Route>
        </Routes>
    </AuthProvider>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/demo" element={<DemoMode />}>
          <Route index element={<Dashboard />} />
          <Route path="activities" element={<Activities />} />
          <Route path="documents" element={<Documents />} />
          <Route path="analytics" element={<Analytics />} />
          <Route path="recommendations" element={<Recommendations />} />
          <Route path="simulator" element={<Simulator />} />
          <Route path="reports" element={<Reports />} />
          <Route path="profile" element={<CompanyProfile />} />
          <Route path="*" element={<Navigate to="/demo" replace />} />
        </Route>
        <Route path="*" element={<ApplicationRoutes />} />
      </Routes>
    </BrowserRouter>
  );
}
