import React from 'react';
import { NavLink, Outlet } from 'react-router-dom';
import {
  LayoutDashboard,
  Building2,
  FileText,
  PlusCircle,
  BarChart3,
  Lightbulb,
  Sliders,
  FileDown,
  LogOut,
  Leaf,
  Calendar,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';

const navItems = [
  { to: '/', label: 'Dashboard', icon: LayoutDashboard },
  { to: '/activities', label: 'Activity Records', icon: PlusCircle },
  { to: '/documents', label: 'Documents & OCR', icon: FileText },
  { to: '/analytics', label: 'Carbon Analytics', icon: BarChart3 },
  { to: '/recommendations', label: 'Recommendations', icon: Lightbulb },
  { to: '/simulator', label: 'What-if Simulator', icon: Sliders },
  { to: '/reports', label: 'Reports', icon: FileDown },
  { to: '/profile', label: 'Company Profile', icon: Building2 },
];

export default function Layout() {
  const { user, organization, selectedPeriod, setSelectedPeriod, logout } = useAuth();

  return (
    <div className="h-screen overflow-hidden flex bg-slate-50">
      {/* Sidebar */}
      <aside className="w-64 bg-slate-900 text-slate-100 flex flex-col shrink-0">
        <div className="p-5 border-b border-slate-800 flex items-center gap-3">
          <div className="w-9 h-9 rounded-lg bg-emerald-500 flex items-center justify-center text-white shadow">
            <Leaf className="w-5 h-5" />
          </div>
          <div>
            <div className="font-bold text-lg tracking-tight text-white">EcoLedger</div>
            <div className="text-[11px] text-emerald-400 uppercase tracking-wider font-medium">
              MSME Carbon Portal
            </div>
          </div>
        </div>

        <nav className="flex-1 p-3 space-y-1 overflow-y-auto">
          {navItems.map(({ to, label, icon: Icon }) => (
            <NavLink
              key={to}
              to={to}
              end={to === '/'}
              className={({ isActive }) =>
                `flex items-center gap-3 px-3.5 py-2.5 rounded-lg text-sm font-medium transition-colors ${
                  isActive
                    ? 'bg-emerald-600 text-white shadow-sm'
                    : 'text-slate-300 hover:bg-slate-800 hover:text-white'
                }`
              }
            >
              <Icon className="w-4 h-4 shrink-0" />
              <span>{label}</span>
            </NavLink>
          ))}
        </nav>

        <div className="p-4 border-t border-slate-800 space-y-3">
          <div className="bg-slate-800/80 rounded-lg p-3">
            <div className="text-xs font-semibold text-white truncate">
              {organization?.name || 'Manufacturing MSME'}
            </div>
            <div className="text-[11px] text-slate-400 truncate mt-0.5">
              {user?.name} · {user?.role}
            </div>
          </div>
          <button
            onClick={logout}
            className="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-lg text-xs font-medium text-slate-300 hover:bg-slate-800 hover:text-white transition"
          >
            <LogOut className="w-4 h-4" />
            Sign Out
          </button>
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex-1 flex flex-col min-w-0 min-h-0">
        <header className="h-16 bg-white border-b border-slate-200 px-6 flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2 text-sm text-slate-600">
            <span className="font-semibold text-slate-900">{organization?.name}</span>
            <span className="text-slate-300">|</span>
            <span>
              {organization?.address?.city
                ? `${organization.address.city}, ${organization.address.country}`
                : 'Manufacturing MSME'}
            </span>
          </div>

          <div className="flex items-center gap-3">
            <label className="flex items-center gap-2 text-xs font-medium text-slate-600 bg-slate-100 px-3 py-1.5 rounded-lg border border-slate-200">
              <Calendar className="w-3.5 h-3.5 text-emerald-600" />
              <span>Reporting Period:</span>
              <input
                type="month"
                value={selectedPeriod}
                onChange={(e) => {
                  const val = e.target.value;
                  if (!val) return;
                  setSelectedPeriod(val);
                }}
                className="bg-transparent font-semibold text-slate-900 focus:outline-none"
              />
            </label>
          </div>
        </header>

        <main className="flex-1 p-6 overflow-y-auto">
          <div className="max-w-7xl mx-auto">
            <Outlet />
          </div>
        </main>
      </div>
    </div>
  );
}
