import React, { useEffect, useRef, useState } from 'react';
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
  Menu,
  X,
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
  const {
    user,
    organization,
    selectedPeriod,
    setSelectedPeriod,
    logout,
    isDemo = false,
    basePath = '',
  } = useAuth();
  const resolveNavPath = (to) => (to === '/' ? (basePath || '/') : `${basePath}${to}`);
  const [menuOpen, setMenuOpen] = useState(false);
  const sidebarRef = useRef(null);
  const menuButtonRef = useRef(null);
  const closeButtonRef = useRef(null);

  useEffect(() => {
    if (!menuOpen) return undefined;
    const desktop = window.matchMedia('(min-width: 1024px)');
    const onDesktop = () => { if (desktop.matches) setMenuOpen(false); };
    const onKeyDown = (event) => {
      if (event.key === 'Escape') setMenuOpen(false);
      if (event.key !== 'Tab') return;
      const items = [...(sidebarRef.current?.querySelectorAll('a[href], button:not([disabled])') || [])]
        .filter((element) => element.getClientRects().length);
      if (!items.length) return;
      if (event.shiftKey && document.activeElement === items[0]) {
        event.preventDefault();
        items[items.length - 1].focus();
      } else if (!event.shiftKey && document.activeElement === items[items.length - 1]) {
        event.preventDefault();
        items[0].focus();
      }
    };
    closeButtonRef.current?.focus();
    desktop.addEventListener('change', onDesktop);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      desktop.removeEventListener('change', onDesktop);
      document.removeEventListener('keydown', onKeyDown);
      if (menuButtonRef.current?.getClientRects().length) menuButtonRef.current.focus();
    };
  }, [menuOpen]);

  return (
    <div className="h-screen overflow-hidden flex bg-slate-50">
      {menuOpen && <button type="button" aria-label="Close navigation" tabIndex={-1}
        onClick={() => setMenuOpen(false)} className="fixed inset-0 z-30 bg-slate-950/50 lg:hidden" />}
      {/* Sidebar */}
      <aside ref={sidebarRef} id="app-sidebar" role={menuOpen ? 'dialog' : undefined}
        aria-modal={menuOpen ? true : undefined} aria-label="Main navigation"
        className={`${menuOpen ? 'fixed inset-y-0 left-0 z-40 flex' : 'hidden'} lg:static lg:flex w-64 max-w-[85vw] bg-slate-900 text-slate-100 flex-col shrink-0`}>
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
          <button ref={closeButtonRef} type="button" aria-label="Close navigation"
            onClick={() => setMenuOpen(false)} className="ml-auto p-2 rounded-lg hover:bg-slate-800 lg:hidden">
            <X className="w-5 h-5" />
          </button>
        </div>

        <nav className="flex-1 p-3 space-y-1 overflow-y-auto">
          {navItems.map(({ to, label, icon: Icon }) => {
            const targetPath = resolveNavPath(to);
            return (
              <NavLink
                key={to}
                to={targetPath}
                onClick={() => setMenuOpen(false)}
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
            );
          })}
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
            {isDemo ? 'Exit Demo' : 'Sign Out'}
          </button>
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex-1 flex flex-col min-w-0 min-h-0">
        <header className="h-16 bg-white border-b border-slate-200 px-3 sm:px-6 flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 text-sm text-slate-600 min-w-0">
            <button ref={menuButtonRef} type="button" aria-label="Open navigation" aria-expanded={menuOpen}
              aria-controls="app-sidebar" onClick={() => setMenuOpen(true)}
              className="p-2 -ml-1 rounded-lg text-slate-700 hover:bg-slate-100 shrink-0 lg:hidden">
              <Menu className="w-5 h-5" />
            </button>
            <span className="font-semibold text-slate-900 truncate">{organization?.name}</span>
            <span className="text-slate-300 hidden lg:inline">|</span>
            <span className="hidden lg:inline">
              {organization?.address?.city
                ? `${organization.address.city}, ${organization.address.country}`
                : 'Manufacturing MSME'}
            </span>
            {isDemo && (
              <span className="px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-800 border border-emerald-200 text-[11px] font-semibold shrink-0">
                Demo Mode · Sample Data
              </span>
            )}
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <label className="flex items-center gap-2 text-xs font-medium text-slate-600 bg-slate-100 px-2 sm:px-3 py-1.5 rounded-lg border border-slate-200">
              <Calendar className="w-3.5 h-3.5 text-emerald-600 hidden sm:block" />
              <span className="hidden sm:inline">Reporting Period:</span>
              <input
                aria-label="Reporting period"
                type="month"
                value={selectedPeriod}
                onChange={(e) => {
                  const val = e.target.value;
                  if (!val) return;
                  setSelectedPeriod(val);
                }}
                className="bg-transparent font-semibold text-slate-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600 w-[128px] sm:w-auto min-w-0"
              />
            </label>
          </div>
        </header>

        <main className="flex-1 min-w-0 min-h-0 p-3 sm:p-6 overflow-y-auto overflow-x-hidden">
          <div className="max-w-7xl mx-auto min-w-0">
            <Outlet />
          </div>
        </main>
      </div>
    </div>
  );
}
