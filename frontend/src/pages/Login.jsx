import React, { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Leaf, Sparkles, ArrowRight } from 'lucide-react';
import { useAuth } from '../context/AuthContext';

function authErrorMessage(err, fallback) {
  const error = err?.response?.data?.error;
  if (typeof error === 'string' && error.trim()) return error;
  if (typeof error?.message === 'string' && error.message.trim()) return error.message;
  return fallback;
}

export default function Login() {
  const { login, demoLogin } = useAuth();
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      await login(email, password);
      navigate('/');
    } catch (err) {
      setError(authErrorMessage(err, 'Login failed'));
    } finally {
      setBusy(false);
    }
  };

  const handleDemo = async () => {
    setError('');
    setBusy(true);
    try {
      await demoLogin();
      navigate('/');
    } catch (err) {
      setError(authErrorMessage(err, 'Failed to launch demo'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-900 via-emerald-950 to-slate-900 flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-white rounded-2xl shadow-2xl p-8 space-y-6">
        <div className="flex items-center gap-3">
          <div className="w-11 h-11 rounded-xl bg-emerald-600 flex items-center justify-center text-white">
            <Leaf className="w-6 h-6" />
          </div>
          <div>
            <h1 className="text-2xl font-bold text-slate-900">EcoLedger</h1>
            <p className="text-xs text-slate-500">AI Carbon Accounting for Manufacturing MSMEs</p>
          </div>
        </div>

        {/* One-Click Hackathon Demo */}
        <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-4 space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-emerald-800 uppercase tracking-wide flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5" /> Live Hackathon Demo
            </span>
            <span className="text-[11px] text-emerald-700">Pre-seeded MSME</span>
          </div>
          <p className="text-xs text-emerald-900">
            Explore <strong>ABC Manufacturing Pvt. Ltd.</strong> with 3 months of Scope 1/2/3 records, hotspots, and ROI recommendations.
          </p>
          <button
            type="button"
            disabled={busy}
            onClick={handleDemo}
            className="w-full py-2.5 px-4 bg-emerald-600 hover:bg-emerald-700 text-white font-semibold text-sm rounded-lg flex items-center justify-center gap-2 transition disabled:opacity-50"
          >
            Try Demo Company <ArrowRight className="w-4 h-4" />
          </button>
        </div>

        <div className="relative flex py-1 items-center">
          <div className="flex-grow border-t border-slate-200" />
          <span className="flex-shrink mx-3 text-xs text-slate-400">or sign in with your account</span>
          <div className="flex-grow border-t border-slate-200" />
        </div>

        {error && (
          <div className="bg-red-50 border border-red-200 text-red-700 text-xs rounded-lg p-3">
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Work Email</label>
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="owner@company.com"
              className="w-full px-3.5 py-2.5 rounded-lg border border-slate-300 text-sm focus:ring-2 focus:ring-emerald-500 focus:border-emerald-500 outline-none"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Password</label>
            <input
              type="password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
              className="w-full px-3.5 py-2.5 rounded-lg border border-slate-300 text-sm focus:ring-2 focus:ring-emerald-500 focus:border-emerald-500 outline-none"
            />
          </div>
          <button
            type="submit"
            disabled={busy}
            className="w-full py-2.5 px-4 bg-slate-900 hover:bg-slate-800 text-white font-semibold text-sm rounded-lg transition disabled:opacity-50"
          >
            {busy ? 'Signing in...' : 'Sign In'}
          </button>
        </form>

        <p className="text-center text-xs text-slate-500">
          New manufacturing unit?{' '}
          <Link to="/register" className="text-emerald-700 font-semibold hover:underline">
            Register your company
          </Link>
        </p>
      </div>
    </div>
  );
}
