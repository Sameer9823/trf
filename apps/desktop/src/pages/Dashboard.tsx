import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type {
  AnalystResultRow,
  DashboardPayload,
  MonthlyDashboardPayload,
  MonthlyEmployeeRow,
  MonthlyTeamTotals,
  StatusSlice,
  EmployeeOfMonth,
} from '@trf/shared';
import {
  Area, AreaChart, Bar, BarChart, CartesianGrid, Cell, Legend, ResponsiveContainer,
  Tooltip, XAxis, YAxis, PieChart, Pie,
} from 'recharts';
import {
  Users, Clock, AlertCircle, CheckCircle, TrendingUp, TrendingDown,
  Award, FileText, Filter, Search, Download, RefreshCw, Calendar,
  ChevronLeft, ChevronRight, Activity, Target, Trophy, Star,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { cardLink, loadDashboard, loadMonthlyDashboard, loadEmployeeOfMonth } from '../lib/dashboard';
import { useAuth } from '../lib/auth';
import { useServerStatus } from '../lib/server-status';
import { OfflineNotice } from '../components/OfflineNotice';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { Icons } from '../components/Icons';

export function Dashboard() {
  const { state, health, serverUrl, lastChecked } = useServerStatus();
  const { employee, can, canAccessModule } = useAuth();
  const [data, setData] = useState<DashboardPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const [animateCharts, setAnimateCharts] = useState(true);

  // Monthly performance state
  const [monthlyData, setMonthlyData] = useState<MonthlyDashboardPayload | null>(null);
  const [monthlyLoading, setMonthlyLoading] = useState(false);
  const [monthlyError, setMonthlyError] = useState<string | null>(null);
  const [selectedMonth, setSelectedMonth] = useState<string>(() => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  });

  // Employee of Month state
  const [eomData, setEomData] = useState<EmployeeOfMonth | null>(null);
  const [eomLoading, setEomLoading] = useState(false);
  const [eomError, setEomError] = useState<string | null>(null);

  // Date range filter state
  const [dateRange, setDateRange] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [departmentFilter, setDepartmentFilter] = useState<string>('all');
  const [currentPage, setCurrentPage] = useState(1);
  const pageSize = 15;

  const load = useCallback(async () => {
    setLoading(true);
    const res = await loadDashboard();
    setLoading(false);
    if (!res.ok) { setError(res.message); return; }
    setError(null);
    setData(res.data);
  }, []);

  const loadMonthly = useCallback(async (month: string) => {
    setMonthlyLoading(true);
    setMonthlyError(null);
    const employeeId = (employee && !can('trf.viewAll')) ? employee.id : undefined;
    const res = await loadMonthlyDashboard(month, employeeId);
    setMonthlyLoading(false);
    if (!res.ok) { setMonthlyError(res.message); setMonthlyData(null); return; }
    setMonthlyData(res.data);
  }, [employee, can]);

  const loadEom = useCallback(async (month?: string) => {
    setEomLoading(true);
    setEomError(null);
    const res = await loadEmployeeOfMonth(month);
    setEomLoading(false);
    if (!res.ok) { setEomError(res.message); setEomData(null); return; }
    setEomData(res.data);
  }, []);

  useEffect(() => {
    if (state === 'offline') { setLoading(false); return; }
    void load();
  }, [load, state, nonce]);

  useEffect(() => {
    if (!data) return;
    const id = setTimeout(() => setAnimateCharts(false), 700);
    return () => clearTimeout(id);
  }, [data]);

  useEffect(() => {
    void loadMonthly(selectedMonth);
  }, [selectedMonth, loadMonthly]);

  useEffect(() => {
    void loadEom(selectedMonth);
  }, [selectedMonth, loadEom]);

  const prefersReduced = useMemo(
    () => typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches,
    [],
  );
  const chartAnim = animateCharts && !prefersReduced;

  // Compute derived data early (before early returns) to satisfy Rules of Hooks
  const totals = data?.totals;
  const completionPct = totals && totals.trfTotal > 0 ? Math.round((totals.trfCompleted / totals.trfTotal) * 100) : 0;
  const inProgressCount = data?.trfStatus.find((x) => x.status === 'In Progress')?.count ?? 0;

  const firstName = employee?.fullName.split(' ')[0] ?? 'there';
  const greeting = greetingFor(new Date());
  const scopeText = data?.scope === 'own'
    ? (data?.showCoa ? "Your team's TRFs, tests and certificates." : "Your team's TRFs and tests.")
    : (data?.showCoa ? 'Every TRF, test and certificate in the system.' : 'Every TRF and test in the system.');
  const statusKind = state === 'connected' ? 'connected' : 'checking';
  const currentDate = new Date().toLocaleDateString('en-GB', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });

  const kpiCards: KpiCard[] = useMemo(() => [
    {
      label: 'Total TRFs',
      value: totals?.trfTotal ?? 0,
      icon: FileText,
      tone: 'primary',
      to: '#/trf',
      hint: 'All requests in scope',
      trend: null,
    },
    {
      label: 'Completed TRFs',
      value: totals?.trfCompleted ?? 0,
      icon: CheckCircle,
      tone: 'success',
      to: cardLink('trf', { workflowStatus: 'Completed' }),
      hint: `Completion rate ${completionPct}%`,
      trend: completionPct > 50 ? 'up' : completionPct > 20 ? 'neutral' : 'down',
    },
    {
      label: 'In Progress',
      value: inProgressCount,
      icon: Activity,
      tone: 'info',
      to: cardLink('trf', { workflowStatus: 'In Progress' }),
      hint: 'Currently being processed',
      trend: 'neutral',
    },
    {
      label: 'Overdue TRFs',
      value: totals?.trfOverdue ?? 0,
      icon: AlertCircle,
      tone: (totals?.trfOverdue ?? 0) > 0 ? 'danger' : 'success',
      to: cardLink('trf', { overdueOnly: 'true' }),
      hint: (totals?.trfOverdue ?? 0) > 0 ? 'Requires immediate attention' : 'No overdue items',
      trend: (totals?.trfOverdue ?? 0) > 0 ? 'down' : 'up',
    },
  ], [totals, completionPct, inProgressCount]);

  const wfCount = useCallback((s: string) => data?.trfStatus.find((x) => x.status === s)?.count ?? 0, [data]);
  const pipelineStages: PipelineStage[] = useMemo(() => [
    { label: 'Received', value: wfCount('Received'), tone: 'neutral', icon: FileText, to: cardLink('trf', { workflowStatus: 'Received' }) },
    { label: 'In Progress', value: wfCount('In Progress'), tone: 'info', icon: Activity, to: cardLink('trf', { workflowStatus: 'In Progress' }) },
    { label: 'Completed', value: totals?.trfCompleted ?? 0, tone: 'success', icon: CheckCircle, to: cardLink('trf', { workflowStatus: 'Completed' }) },
    { label: 'Cancelled', value: wfCount('Cancelled'), tone: 'muted', icon: AlertCircle, to: cardLink('trf', { workflowStatus: 'Cancelled' }) },
  ], [wfCount, totals]);

  const attentionItems: AttentionItem[] = useMemo(() => [
    ...((totals?.trfOverdue ?? 0) > 0
      ? [{ label: 'Overdue TRFs', count: totals?.trfOverdue ?? 0, tone: 'danger' as const, to: cardLink('trf', { overdueOnly: 'true' }), icon: AlertCircle }]
      : []),
    ...((totals?.analysisDelayedTests ?? 0) > 0
      ? [{ label: 'Delayed Tests', count: totals?.analysisDelayedTests ?? 0, tone: 'warning' as const, to: canAccessModule('ard') ? '#/ard' : '', icon: Clock }]
      : []),
    ...(data?.showCoa && (totals?.coaAwaitingIssue ?? 0) > 0
      ? [{ label: 'Certificates Awaiting Issue', count: totals?.coaAwaitingIssue ?? 0, tone: 'warning' as const, to: cardLink('coa', { status: 'Draft,Under Review,Approved' }), icon: FileText }]
      : []),
  ], [totals, data?.showCoa, canAccessModule]);

  const rankedEmployees = useMemo(() => [...(data?.trfByEmployee ?? [])].sort(
    (a, b) => b.total - a.total || b.completed - a.completed,
  ), [data]);

  const monthlyEmpty = data?.monthlyTrfs.every((p) => p.count === 0) ?? true;

  const canViewAll = employee ? can('trf.viewAll') : false;
  const [yearStr, monthStr] = selectedMonth.split('-');
  const monthLabelStr = monthLabelFor(selectedMonth);
  const monthEnded = monthlyData?.monthEnded ?? false;

  // Get unique departments for filter
  const departments = useMemo(() => {
    const depts = new Set<string>();
    monthlyData?.employees.forEach(emp => depts.add(emp.department));
    return Array.from(depts).filter(Boolean).sort();
  }, [monthlyData]);

  // Filter and paginate monthly employees
  const filteredEmployees = useMemo(() => {
    if (!monthlyData) return [];
    return monthlyData.employees.filter(emp => {
      const matchesSearch = !searchQuery || emp.employeeName.toLowerCase().includes(searchQuery.toLowerCase());
      const matchesDept = departmentFilter === 'all' || emp.department === departmentFilter;
      return matchesSearch && matchesDept;
    });
  }, [monthlyData, searchQuery, departmentFilter]);

  const paginatedEmployees = useMemo(() => {
    const start = (currentPage - 1) * pageSize;
    return filteredEmployees.slice(start, start + pageSize);
  }, [filteredEmployees, currentPage]);

  const totalPages = Math.ceil(filteredEmployees.length / pageSize);

  // Recent Activity Data
  const recentActivity = useMemo(() => {
    const activities: ActivityItem[] = [];
    if (!data) return activities;
    data.monthlyTrfs.slice(-3).forEach((m, i) => {
      if (m.count > 0) {
        activities.push({
          id: `trf-${m.month}`,
          type: 'trf_created',
          title: `${m.count} TRF${m.count > 1 ? 's' : ''} received`,
          subtitle: m.label,
          time: new Date(`${m.month}-01`).toLocaleDateString('en-GB', { month: 'short', day: 'numeric' }),
          status: 'info',
        });
      }
    });
    if ((totals?.trfCompleted ?? 0) > 0) {
      const completed = totals?.trfCompleted ?? 0;
      activities.push({
        id: 'completed',
        type: 'trf_completed',
        title: `${completed} TRF${completed > 1 ? 's' : ''} completed`,
        subtitle: 'This period',
        time: new Date(data.generatedAt).toLocaleDateString('en-GB', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
        status: 'success',
      });
    }
    if ((totals?.analysisDelayedTests ?? 0) > 0) {
      const delayed = totals?.analysisDelayedTests ?? 0;
      activities.push({
        id: 'pending-approval',
        type: 'pending_approval',
        title: `${delayed} test${delayed > 1 ? 's' : ''} pending review`,
        subtitle: 'Awaiting AGM approval',
        time: new Date().toLocaleDateString('en-GB', { month: 'short', day: 'numeric' }),
        status: 'warning',
      });
    }
    data.workload.slice(0, 3).forEach(w => {
      if (w.submitted > 0) {
        activities.push({
          id: `analyst-${w.employeeId}`,
          type: 'analyst_activity',
          title: `${w.employeeName} submitted ${w.submitted} result${w.submitted > 1 ? 's' : ''}`,
          subtitle: 'Analyst activity',
          time: new Date(data.generatedAt).toLocaleDateString('en-GB', { month: 'short', day: 'numeric' }),
          status: 'info',
        });
      }
    });
    return activities.slice(0, 8);
  }, [data, totals]);

  if (state === 'offline') return <div className="page page--wide"><OfflineNotice /></div>;

  if (loading && !data) {
    return (
      <div className="page page--wide">
        <div className="dash">
          <div className="skel dash-skel-banner" />
          <div className="dash-skel-grid">
            <div className="skel dash-skel-card" />
            <div className="skel dash-skel-card" />
            <div className="skel dash-skel-card" />
            <div className="skel dash-skel-card" />
          </div>
          <div className="skel dash-skel-panel" />
        </div>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="page page--wide">
        <h1>Dashboard</h1>
        <p className="error-text" role="alert">{error ?? 'The dashboard could not be loaded.'}</p>
        <button className="btn" onClick={() => setNonce((n) => n + 1)}>Try again</button>
      </div>
    );
  }

  // TypeScript refinement: data is guaranteed to exist here
  const t = data.totals;

  const prevMonth = () => {
    const d = new Date(Number(yearStr), Number(monthStr) - 1, 1);
    d.setMonth(d.getMonth() - 1);
    setSelectedMonth(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
  };
  const nextMonth = () => {
    const d = new Date(Number(yearStr), Number(monthStr) - 1, 1);
    d.setMonth(d.getMonth() + 1);
    const now = new Date();
    const currentMonthStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const nextMonthStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    if (nextMonthStr <= currentMonthStr) {
      setSelectedMonth(nextMonthStr);
    }
  };

  return (
    <div className="page page--wide">
      <div className="dash">
        {/* Section A: Welcome Header */}
        <header className="dash-header">
          <div className="dash-header__left">
            <div className="dash-header__greeting-row">
              <span className="dash-header__greeting">{greeting}, {firstName}</span>
              <span className="dash-header__divider" aria-hidden="true">·</span>
              <span className="dash-header__date">{currentDate}</span>
            </div>
            <p className="dash-header__scope">
              {employee ? `${employee.role} · ` : ''}{scopeText}
            </p>
          </div>
          <div className="dash-header__center">
            <div className="dash-header__stats">
              <strong>{t.trfTotal.toLocaleString()}</strong>
              <span>TRFs in scope</span>
            </div>
          </div>
          <div className="dash-header__right">
            <div className="dash-header__filter-group">
              <label htmlFor="date-range" className="sr-only">Date range</label>
              <select
                id="date-range"
                className="dash-header__select"
                value={dateRange}
                onChange={(e) => setDateRange(e.target.value)}
              >
                <option value="all">All Time</option>
                <option value="month">This Month</option>
                <option value="quarter">This Quarter</option>
                <option value="year">This Year</option>
              </select>
            </div>
            <span className={`server-badge server-badge--${statusKind}`} role="status">
              <span className="server-badge__dot" aria-hidden="true" />
              {state === 'connected' ? 'Connected' : 'Checking…'}
            </span>
            <button className="btn btn--icon" onClick={() => setNonce((n) => n + 1)} disabled={loading} aria-label="Refresh dashboard">
              <RefreshCw size={18} />
            </button>
          </div>
        </header>

        {error && <p className="error-text" role="alert">{error}</p>}

        {/* Section B: KPI Cards */}
        <section aria-labelledby="kpi-title" className="kpi-section">
          <h2 id="kpi-title" className="sr-only">Key Performance Indicators</h2>
          <div className="kpi-grid">
            {kpiCards.map((card) => (
              <KpiCard key={card.label} card={card} />
            ))}
          </div>
        </section>

        {/* Attention Items */}
        {attentionItems.length > 0 && (
          <section className="attention-section" aria-label="Needs attention">
            <div className="attention-banner">
              <AlertCircle className="attention-banner__icon" size={20} />
              <span className="attention-banner__title">Needs Attention</span>
              <div className="attention-banner__items">
                {attentionItems.map((item) => (
                  <Link
                    key={item.label}
                    className={`attention-banner__item attention-banner__item--${item.tone}`}
                    to={item.to.replace('#', '')}
                    title={`Show all ${item.label.toLowerCase()}`}
                  >
                    <item.icon className="attention-banner__item-icon" size={14} />
                    <strong>{item.count.toLocaleString()}</strong>
                    <span>{item.label}</span>
                  </Link>
                ))}
              </div>
            </div>
          </section>
        )}

        {/* Section C: TRF Workflow Pipeline */}
        <section aria-labelledby="pipeline-title" className="pipeline-section">
          <div className="section-header">
            <h2 id="pipeline-title" className="section-title">TRF Workflow Pipeline</h2>
            <p className="section-subtitle">Track TRFs through the workflow stages</p>
          </div>
          <div className="pipeline-visualization">
            {pipelineStages.map((stage, index) => (
              <Fragment key={stage.label}>
                <Link
                  className={`pipeline-stage pipeline-stage--${stage.tone}`}
                  to={stage.to.replace('#', '')}
                  title={`Show ${stage.label.toLowerCase()} TRFs`}
                >
                  <div className="pipeline-stage__icon-wrapper">
                    <stage.icon className="pipeline-stage__icon" size={20} />
                  </div>
                  <div className="pipeline-stage__content">
                    <span className="pipeline-stage__label">{stage.label}</span>
                    <span className="pipeline-stage__value">{stage.value.toLocaleString()}</span>
                  </div>
                  <div className="pipeline-stage__progress" style={{ '--progress': `${pipelineStages.reduce((sum, s, i) => sum + (i <= index ? s.value : 0), 0) / (t.trfTotal || 1) * 100}%` } as React.CSSProperties} />
                </Link>
                {index < pipelineStages.length - 1 && (
                  <div className="pipeline-connector" aria-hidden="true">
                    <span className="pipeline-connector__line" />
                    <span className="pipeline-connector__arrow">→</span>
                  </div>
                )}
              </Fragment>
            ))}
          </div>
        </section>

        <div className="dash-grid">
          {/* Section D: Employee of the Month */}
          <ErrorBoundary fallback={<div className="panel panel--error">Employee of the Month unavailable — <button className="btn btn--ghost" onClick={() => loadEom(selectedMonth)}>Retry</button></div>}>
            <Panel title={eomData?.provisional ? 'Employee of the Month (Provisional)' : 'Employee of the Month'} subtitle={monthLabelStr}>
              {eomLoading ? (
                <div className="eom-skeleton">
                  <div className="skel eom-skel-avatar" />
                  <div className="skel eom-skel-text" />
                  <div className="skel eom-skel-text-short" />
                </div>
              ) : eomData ? (
                eomData.noEligibleEmployee ? (
                  <div className="eom-card eom-card--empty">
                    <Trophy className="eom-card__icon-empty" size={48} />
                    <p className="eom-card__empty-title">No Employee of the Month</p>
                    <p className="eom-card__empty-note">No eligible employees met the minimum of 3 reviewed results this month.</p>
                  </div>
                ) : (
                  <div className="eom-card">
                    <div className="eom-card__avatar" aria-hidden="true">
                      {eomData.employeeName.charAt(0).toUpperCase()}
                    </div>
                    <div className="eom-card__info">
                      <p className="eom-card__name">{eomData.employeeName}</p>
                      <p className="eom-card__details">
                        {eomData.designation} · {eomData.department}
                      </p>
                      <p className="eom-card__month">
                        {eomData.provisional
                          ? `Provisional leader for ${monthLabelStr}`
                          : `Winner for ${monthLabelStr}`}
                      </p>
                    </div>
                    <div className="eom-card__badges">
                      <Star className="eom-card__star" size={24} fill="currentColor" />
                      {eomData.provisional && (
                        <span className="badge badge--warning">Provisional</span>
                      )}
                    </div>
                  </div>
                )
              ) : (
                <p className="chart-empty">No data available</p>
              )}
            </Panel>
          </ErrorBoundary>

          {/* Section E: Analytics - Monthly TRFs Received */}
          <ErrorBoundary fallback={<div className="panel panel--error">Chart unavailable — <button className="btn btn--ghost" onClick={() => setNonce((n) => n + 1)}>Retry</button></div>}>
            <Panel title="Monthly TRFs Received" subtitle="Last 12 months trend">
              {monthlyEmpty ? (
                <p className="chart-empty">No TRFs in this period yet.</p>
              ) : (
                <>
                  <p className="sr-only">
                    {`Monthly TRF receipts over the last 12 months; ${data.monthlyTrfs.reduce((s, p) => s + p.count, 0)} in total.`}
                  </p>
                  <ResponsiveContainer width="100%" height={280}>
                    <AreaChart data={data.monthlyTrfs} margin={{ top: 8, right: 12, bottom: 4, left: -18 }}>
                      <defs>
                        <linearGradient id="trfFill" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="0%" stopColor={CHART.primary} stopOpacity={0.25} />
                          <stop offset="100%" stopColor={CHART.primary} stopOpacity={0} />
                        </linearGradient>
                      </defs>
                      <CartesianGrid stroke={CHART.grid} vertical={false} strokeDasharray="4 4" />
                      <XAxis dataKey="label" tick={{ fontSize: 11, fill: 'var(--color-text-muted)' }} interval="preserveStartEnd" axisLine={false} tickLine={false} />
                      <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: 'var(--color-text-muted)' }} axisLine={false} tickLine={false} />
                      <Tooltip contentStyle={TOOLTIP_STYLE} formatter={(v: number) => [`${v} TRF${v === 1 ? '' : 's'}`, 'Received']} />
                      <Area
                        type="monotone"
                        dataKey="count"
                        stroke={CHART.primary}
                        strokeWidth={2.5}
                        fill="url(#trfFill)"
                        dot={false}
                        activeDot={{ r: 5, strokeWidth: 2, fill: 'var(--color-surface)', stroke: CHART.primary }}
                        isAnimationActive={chartAnim}
                        animationDuration={800}
                        animationEasing="ease-out"
                      />
                    </AreaChart>
                  </ResponsiveContainer>
                </>
              )}
            </Panel>
          </ErrorBoundary>

          {/* Section E: Analytics - TRF Status Distribution (Donut Chart) */}
          <ErrorBoundary fallback={<div className="panel panel--error">Chart unavailable — <button className="btn btn--ghost" onClick={() => setNonce((n) => n + 1)}>Retry</button></div>}>
            <Panel title="TRF Status Distribution" subtitle="Current workflow status breakdown">
              <ResponsiveContainer width="100%" height={280}>
                <PieChart>
                  <Pie
                    data={data.trfStatus.filter(d => d.count > 0)}
                    cx="50%"
                    cy="50%"
                    innerRadius={60}
                    outerRadius={100}
                    paddingAngle={2}
                    dataKey="count"
                    nameKey="status"
                    label={({ status, count, percent }) => `${status} ${(percent * 100).toFixed(0)}%`}
                    labelLine={false}
                    isAnimationActive={chartAnim}
                    animationDuration={800}
                  >
                    {data.trfStatus.filter(d => d.count > 0).map((entry, index) => (
                      <Cell key={`cell-${index}`} fill={TRF_PALETTE[entry.status] ?? CHART.primarySoft} />
                    ))}
                  </Pie>
                  <Tooltip contentStyle={TOOLTIP_STYLE} formatter={(v: number) => [`${v} TRF${v === 1 ? '' : 's'}`, 'Count']} />
                  <Legend
                    iconType="circle"
                    iconSize={10}
                    wrapperStyle={{ fontSize: 12, paddingTop: 16 }}
                    layout="vertical"
                    align="right"
                    verticalAlign="middle"
                  />
                </PieChart>
              </ResponsiveContainer>
            </Panel>
          </ErrorBoundary>

          {/* Section E: Analytics - Analysis Status */}
          <ErrorBoundary fallback={<div className="panel panel--error">Chart unavailable — <button className="btn btn--ghost" onClick={() => setNonce((n) => n + 1)}>Retry</button></div>}>
            <Panel title="Analysis Status" subtitle="ARD test assignment status">
              <StatusBars data={data.analysisStatus} palette={ANALYSIS_PALETTE} animate={chartAnim}
                linkFor={canAccessModule('ard') ? () => '#/ard' : undefined} />
            </Panel>
          </ErrorBoundary>

          {/* Section E: Analytics - Analyst Results */}
          {data.workload.length > 0 && (
            <ErrorBoundary fallback={<div className="panel panel--error">Chart unavailable — <button className="btn btn--ghost" onClick={() => setNonce((n) => n + 1)}>Retry</button></div>}>
              <Panel title={data.scope === 'own' ? 'Your Analyst Results' : 'Analyst Results'} subtitle="Performance overview">
                <ResponsiveContainer width="100%" height={280}>
                  <BarChart data={data.workload} layout="vertical" margin={{ top: 8, right: 12, bottom: 4, left: 8 }}>
                    <CartesianGrid stroke={CHART.grid} horizontal={false} strokeDasharray="4 4" />
                    <XAxis type="number" allowDecimals={false} tick={{ fontSize: 11, fill: 'var(--color-text-muted)' }} axisLine={false} tickLine={false} />
                    <YAxis type="category" dataKey="employeeName" width={140} tick={{ fontSize: 12, fill: 'var(--color-text)' }} axisLine={false} tickLine={false} />
                    <Tooltip contentStyle={TOOLTIP_STYLE} cursor={{ fill: CHART.cursor }} />
                    <Legend iconType="circle" iconSize={8} wrapperStyle={{ fontSize: 12, paddingTop: 8 }} />
                    <Bar dataKey="assigned" name="Assigned" stackId="work" fill={CHART.primarySoft} isAnimationActive={chartAnim} animationDuration={500} radius={[0, 4, 4, 0]} />
                    <Bar dataKey="inProgress" name="In Progress" stackId="work" fill={CHART.primary} radius={[0, 4, 4, 0]} />
                    <Bar dataKey="delayed" name="Delayed" stackId="work" fill={CHART.amber} radius={[0, 4, 4, 0]} />
                    <Bar dataKey="passed" name="Passed" stackId="done" fill={CHART.green} radius={[4, 0, 0, 4]} />
                    <Bar dataKey="failed" name="Failed" stackId="done" fill={CHART.red} radius={[4, 0, 0, 4]} />
                  </BarChart>
                </ResponsiveContainer>
              </Panel>
            </ErrorBoundary>
          )}
        </div>

        {/* Section F: Employee Performance Table */}
        <ErrorBoundary fallback={<div className="panel panel--error">Monthly performance unavailable — <button className="btn btn--ghost" onClick={() => loadMonthly(selectedMonth)}>Retry</button></div>}>
          <Panel title="Employee Performance" subtitle={monthLabelStr}>
            <div className="monthly-perf-header">
              <div className="monthly-perf-controls">
                <div className="monthly-perf-month-picker">
                  <button className="btn btn--ghost btn--icon" onClick={prevMonth} disabled={monthlyLoading} aria-label="Previous month">
                    <ChevronLeft size={18} />
                  </button>
                  <span className="monthly-perf-month-label">{monthLabelStr}</span>
                  {monthEnded && <span className="badge badge--success">Month Final</span>}
                  <button className="btn btn--ghost btn--icon" onClick={nextMonth} disabled={monthlyLoading} aria-label="Next month">
                    <ChevronRight size={18} />
                  </button>
                </div>
              </div>
              {canViewAll && can('reports.export') && monthlyData && (
                <button className="btn btn--primary" onClick={() => exportMonthlyToExcel(monthlyData, selectedMonth)} disabled={monthlyLoading}>
                  <Download size={16} /> Export to Excel
                </button>
              )}
            </div>

            {monthlyLoading && (
              <div className="monthly-perf-skeleton">
                <div className="skel monthly-perf-skel-row" />
                <div className="skel monthly-perf-skel-row" />
                <div className="skel monthly-perf-skel-row" />
              </div>
            )}

            {monthlyError && <p className="error-text" role="alert">{monthlyError}</p>}

            {monthlyData && !monthlyLoading && !monthlyError && (
              <>
                {monthlyData.employees.length === 0 ? (
                  <p className="chart-empty">No data for this month.</p>
                ) : canViewAll ? (
                  <>
                    <div className="employee-table-toolbar">
                      <div className="employee-table-search">
                        <Search className="employee-table-search__icon" size={18} />
                        <input
                          type="text"
                          placeholder="Search employees..."
                          value={searchQuery}
                          onChange={(e) => { setSearchQuery(e.target.value); setCurrentPage(1); }}
                          className="employee-table-search__input"
                        />
                      </div>
                      <div className="employee-table-filters">
                        <Filter className="employee-table-filters__icon" size={18} />
                        <select
                          value={departmentFilter}
                          onChange={(e) => { setDepartmentFilter(e.target.value); setCurrentPage(1); }}
                          className="employee-table-filters__select"
                        >
                          <option value="all">All Departments</option>
                          {departments.map(dept => (
                            <option key={dept} value={dept}>{dept}</option>
                          ))}
                        </select>
                      </div>
                    </div>

                    <div className="employee-table-wrapper">
                      <table className="employee-table" role="grid">
                        <thead>
                          <tr>
                            <th scope="col">Employee</th>
                            <th scope="col">Designation</th>
                            <th scope="col">Department</th>
                            <th scope="col">TRFs Created</th>
                            <th scope="col">TRFs Worked On</th>
                            <th scope="col">TRFs Completed</th>
                            <th scope="col">Tests Assigned</th>
                            <th scope="col">Tests Completed</th>
                            <th scope="col">Accuracy %</th>
                            <th scope="col">First-Time-Right %</th>
                            <th scope="col">Avg Turnaround</th>
                            {monthlyData.employees[0]?.rank !== null && <th scope="col">Rank</th>}
                          </tr>
                        </thead>
                        <tbody>
                          {paginatedEmployees.map((row) => (
                            <tr key={row.employeeId}>
                              <td className="employee-table__name">
                                <div className="employee-table__avatar">{row.employeeName.charAt(0).toUpperCase()}</div>
                                <span>{row.employeeName}</span>
                              </td>
                              <td>{row.designation}</td>
                              <td>{row.department}</td>
                              <td>{row.trfsCreated.toLocaleString()}</td>
                              <td>{row.trfsWorkedOn.toLocaleString()}</td>
                              <td><strong className="text-success">{row.trfsCompleted.toLocaleString()}</strong></td>
                              <td>{row.testsAssigned.toLocaleString()}</td>
                              <td>{row.testsApproved.toLocaleString()}</td>
                              <td>
                                <span className={`accuracy-badge ${getAccuracyBadgeClass(row.accuracyPct)}`}>
                                  {row.accuracyPct !== null ? `${row.accuracyPct.toFixed(1)}%` : 'n/a'}
                                </span>
                              </td>
                              <td>
                                <span className={`accuracy-badge ${getAccuracyBadgeClass(row.firstTimeRightPct)}`}>
                                  {row.firstTimeRightPct !== null ? `${row.firstTimeRightPct.toFixed(1)}%` : 'n/a'}
                                </span>
                              </td>
                              <td>{row.avgTurnaroundDays !== null ? `${row.avgTurnaroundDays.toFixed(1)}d` : 'n/a'}</td>
                              {row.rank !== null && (
                                <td><span className="rank-badge">#{row.rank} of {row.totalRanked}</span></td>
                              )}
                            </tr>
                          ))}
                          {monthlyData.teamTotals && (
                            <tr className="employee-table__total-row">
                              <td className="employee-table__name">
                                <strong>TOTAL</strong>
                              </td>
                              <td></td>
                              <td></td>
                              <td>{monthlyData.teamTotals.trfsCreated.toLocaleString()}</td>
                              <td>{monthlyData.teamTotals.trfsWorkedOn.toLocaleString()}</td>
                              <td><strong className="text-success">{monthlyData.teamTotals.trfsCompleted.toLocaleString()}</strong></td>
                              <td>{monthlyData.teamTotals.testsAssigned.toLocaleString()}</td>
                              <td>{monthlyData.teamTotals.testsApproved.toLocaleString()}</td>
                              <td>
                                <span className={`accuracy-badge ${getAccuracyBadgeClass(monthlyData.teamTotals.accuracyPct)}`}>
                                  {monthlyData.teamTotals.accuracyPct !== null ? `${monthlyData.teamTotals.accuracyPct.toFixed(1)}%` : 'n/a'}
                                </span>
                              </td>
                              <td>
                                <span className={`accuracy-badge ${getAccuracyBadgeClass(monthlyData.teamTotals.firstTimeRightPct)}`}>
                                  {monthlyData.teamTotals.firstTimeRightPct !== null ? `${monthlyData.teamTotals.firstTimeRightPct.toFixed(1)}%` : 'n/a'}
                                </span>
                              </td>
                              <td>{monthlyData.teamTotals.avgTurnaroundDays !== null ? `${monthlyData.teamTotals.avgTurnaroundDays.toFixed(1)}d` : 'n/a'}</td>
                              {monthlyData.employees[0]?.rank !== null && <td></td>}
                            </tr>
                          )}
                        </tbody>
                      </table>
                    </div>

                    {totalPages > 1 && (
                      <div className="employee-table-pagination">
                        <span className="pagination-info">
                          Showing {((currentPage - 1) * pageSize) + 1} to {Math.min(currentPage * pageSize, filteredEmployees.length)} of {filteredEmployees.length} employees
                        </span>
                        <div className="pagination-controls">
                          <button
                            className="btn btn--ghost btn--sm"
                            onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
                            disabled={currentPage === 1}
                            aria-label="Previous page"
                          >
                            <ChevronLeft size={16} />
                          </button>
                          <span className="pagination-page">
                            Page {currentPage} of {totalPages}
                          </span>
                          <button
                            className="btn btn--ghost btn--sm"
                            onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))}
                            disabled={currentPage === totalPages}
                            aria-label="Next page"
                          >
                            <ChevronRight size={16} />
                          </button>
                        </div>
                      </div>
                    )}

                    {monthEnded && <p className="monthly-perf-final-note">Month final — figures are locked.</p>}
                  </>
                ) : (
                  <MonthlyPerformanceTiles
                    employee={monthlyData.employees[0]}
                    monthEnded={monthEnded}
                  />
                )}
              </>
            )}
          </Panel>
        </ErrorBoundary>

        {/* Section G: Recent Activity */}
        <section aria-labelledby="activity-title" className="activity-section">
          <div className="section-header">
            <h2 id="activity-title" className="section-title">Recent Activity</h2>
            <p className="section-subtitle">Latest updates across the system</p>
          </div>
          <div className="activity-list">
            {recentActivity.map((activity) => (
              <ActivityItem key={activity.id} activity={activity} />
            ))}
            {recentActivity.length === 0 && (
              <p className="chart-empty">No recent activity</p>
            )}
          </div>
        </section>

        <footer className="dash-foot">
          <dl className="dash-foot__grid">
            <dt>Company server</dt><dd>{serverUrl}</dd>
            <dt>Database</dt><dd>{health?.database === 'connected' ? 'Connected' : 'Unavailable'}</dd>
            <dt>Server version</dt><dd>{health?.version ?? '—'}</dd>
            <dt>Figures as at</dt><dd>{new Date(data.generatedAt).toLocaleString()}</dd>
            <dt>Last refreshed</dt><dd>{lastChecked ? lastChecked.toLocaleTimeString() : '—'}</dd>
          </dl>
          {employee && (
            <p className="dash-foot__who">
              Signed in as {employee.fullName} ({employee.role}). Figures follow this account's access.
            </p>
          )}
        </footer>
      </div>
    </div>
  );
}

// --- Types ---
interface KpiCard {
  label: string;
  value: number;
  icon: LucideIcon;
  tone: 'primary' | 'success' | 'info' | 'danger' | 'warning' | 'neutral';
  to: string;
  hint: string;
  trend: 'up' | 'down' | 'neutral' | null;
}

interface PipelineStage {
  label: string;
  value: number;
  tone: 'neutral' | 'info' | 'success' | 'muted';
  icon: LucideIcon;
  to: string;
}

interface AttentionItem {
  label: string;
  count: number;
  tone: 'danger' | 'warning';
  to: string;
  icon: LucideIcon;
}

interface ActivityItem {
  id: string;
  type: 'trf_created' | 'trf_completed' | 'pending_approval' | 'analyst_activity';
  title: string;
  subtitle: string;
  time: string;
  status: 'info' | 'success' | 'warning';
}

// --- Components ---

function KpiCard({ card }: { card: KpiCard }) {
  const Icon = card.icon;
  const TrendIcon = card.trend === 'up' ? TrendingUp : card.trend === 'down' ? TrendingDown : null;
  const trendClass = card.trend === 'up' ? 'trend-up' : card.trend === 'down' ? 'trend-down' : '';

  return (
    <Link className={`kpi-card kpi-card--${card.tone}`} to={card.to.replace('#', '')} title={`Show ${card.label.toLowerCase()}`}>
      <div className="kpi-card__icon-wrapper">
        <Icon className="kpi-card__icon" size={24} />
      </div>
      <div className="kpi-card__content">
        <span className="kpi-card__label">{card.label}</span>
        <div className="kpi-card__value-row">
          <span className="kpi-card__value">{card.value.toLocaleString()}</span>
          {TrendIcon && <TrendIcon className={`kpi-card__trend ${trendClass}`} size={16} />}
        </div>
        <span className="kpi-card__hint">{card.hint}</span>
      </div>
      <div className="kpi-card__accent" />
    </Link>
  );
}

function Panel({ title, subtitle, children }: { title: string; subtitle?: string; children: React.ReactNode }) {
  return (
    <section className="panel">
      <header className="panel__header">
        <div>
          <h2 className="panel__title">{title}</h2>
          {subtitle && <p className="panel__subtitle">{subtitle}</p>}
        </div>
      </header>
      <div className="panel__content">{children}</div>
    </section>
  );
}

function MonthlyPerformanceTiles({ employee, monthEnded }: { employee: MonthlyEmployeeRow; monthEnded: boolean }) {
  const tiles: { label: string; value: string | number; tone: Tone; hint?: string }[] = [
    { label: 'TRFs Created', value: employee.trfsCreated, tone: 'info', hint: 'TRFs you created this month' },
    { label: 'TRFs Worked On', value: employee.trfsWorkedOn, tone: 'info', hint: 'TRFs where you ran at least one test' },
    { label: 'TRFs Completed', value: employee.trfsCompleted, tone: 'ok', hint: 'TRFs locked (finally approved) this month' },
    { label: 'Tests Assigned', value: employee.testsAssigned, tone: 'neutral', hint: 'Tests assigned to you this month' },
    { label: 'Tests Submitted', value: employee.testsSubmitted, tone: 'info', hint: 'Tests you submitted this month' },
    { label: 'Tests Approved', value: employee.testsApproved, tone: 'ok', hint: 'Tests approved by AGM this month' },
    { label: 'Tests Rejected', value: employee.testsRejected, tone: 'danger', hint: 'Tests rejected by AGM this month (from history)' },
    { label: 'Retests Required', value: employee.testsRetests, tone: 'warn', hint: 'Tests moved to Re-test Required this month' },
    { label: 'Open at Month End', value: employee.testsOpenAtMonthEnd, tone: 'neutral', hint: 'Tests still open at month end' },
    { label: 'Overdue at Month End', value: employee.testsOverdueAtMonthEnd, tone: employee.testsOverdueAtMonthEnd > 0 ? 'danger' : 'neutral', hint: 'Tests overdue at month end' },
    {
      label: 'Accuracy %',
      value: employee.accuracyPct !== null ? `${employee.accuracyPct.toFixed(1)}%` : 'n/a',
      tone: employee.accuracyPct !== null && employee.accuracyPct >= 90 ? 'ok' : employee.accuracyPct !== null && employee.accuracyPct >= 70 ? 'warn' : employee.accuracyPct !== null ? 'danger' : 'neutral',
      hint: 'Approved ÷ (Approved + Rejected) for results reviewed this month'
    },
    {
      label: 'First-Time-Right %',
      value: employee.firstTimeRightPct !== null ? `${employee.firstTimeRightPct.toFixed(1)}%` : 'n/a',
      tone: employee.firstTimeRightPct !== null && employee.firstTimeRightPct >= 90 ? 'ok' : employee.firstTimeRightPct !== null && employee.firstTimeRightPct >= 70 ? 'warn' : employee.firstTimeRightPct !== null ? 'danger' : 'neutral',
      hint: 'Results approved without earlier rejection ÷ Results submitted'
    },
    { label: 'Pass', value: employee.outcomePass, tone: 'ok', hint: 'Approved results with Pass outcome' },
    { label: 'Fail', value: employee.outcomeFail, tone: 'danger', hint: 'Approved results with Fail outcome' },
    { label: 'Not Specified', value: employee.outcomeNotSpecified, tone: 'warn', hint: 'Approved results with Not Specified outcome' },
    { label: 'NA', value: employee.outcomeNa, tone: 'neutral', hint: 'Approved results with NA outcome' },
    {
      label: 'Avg Turnaround (days)',
      value: employee.avgTurnaroundDays !== null ? employee.avgTurnaroundDays.toFixed(1) : 'n/a',
      tone: 'info',
      hint: 'Assignment to submission, for results submitted this month'
    },
  ];

  if (employee.rank !== null && employee.totalRanked !== null) {
    tiles.push({
      label: 'Rank',
      value: `Rank ${employee.rank} of ${employee.totalRanked}`,
      tone: 'info',
      hint: 'Your rank among eligible employees this month',
    });
  }

  return (
    <div className="monthly-perf-tiles">
      {tiles.map((tile) => (
        <div key={tile.label} className={`monthly-perf-tile monthly-perf-tile--${tile.tone}`}>
          <span className="monthly-perf-tile__label">{tile.label}</span>
          <span className="monthly-perf-tile__value">{typeof tile.value === 'number' ? tile.value.toLocaleString() : tile.value}</span>
          {tile.hint && <span className="monthly-perf-tile__hint">{tile.hint}</span>}
        </div>
      ))}
    </div>
  );
}

function ActivityItem({ activity }: { activity: ActivityItem }) {
  const getStatusIcon = () => {
    switch (activity.status) {
      case 'success': return <CheckCircle size={16} className="activity-icon--success" />;
      case 'warning': return <AlertCircle size={16} className="activity-icon--warning" />;
      default: return <Activity size={16} className="activity-icon--info" />;
    }
  };

  return (
    <div className="activity-item">
      <div className="activity-item__icon activity-item__icon--${activity.status}">
        {getStatusIcon()}
      </div>
      <div className="activity-item__content">
        <p className="activity-item__title">{activity.title}</p>
        <p className="activity-item__subtitle">{activity.subtitle}</p>
      </div>
      <time className="activity-item__time" dateTime={activity.time}>{activity.time}</time>
    </div>
  );
}

// --- Helpers ---

type Tone = 'neutral' | 'info' | 'warn' | 'danger' | 'ok';

function greetingFor(now: Date): string {
  const h = now.getHours();
  if (h < 12) return 'Good morning';
  if (h < 17) return 'Good afternoon';
  return 'Good evening';
}

function monthLabelFor(month: string): string {
  const [year, m] = month.split('-');
  const names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${names[Number(m) - 1] ?? m} ${year}`;
}

function exportMonthlyToExcel(data: MonthlyDashboardPayload, month: string) {
  const params = new URLSearchParams({ month, sheets: 'Monthly Performance' });
  const apiPath = `/api/reports/export.xlsx?${params.toString()}`;
  const fileName = `Monthly_Performance_${month}.xlsx`;
  window.trf.downloadBlob(apiPath, fileName);
}

function getAccuracyBadgeClass(pct: number | null): string {
  if (pct === null) return 'accuracy-badge--neutral';
  if (pct >= 90) return 'accuracy-badge--success';
  if (pct >= 70) return 'accuracy-badge--warning';
  return 'accuracy-badge--danger';
}

const TOOLTIP_STYLE = {
  borderRadius: 8,
  border: '1px solid var(--line)',
  fontSize: 12,
  boxShadow: '0 6px 16px rgba(44,24,18,.08)',
  background: 'var(--color-surface)',
  color: 'var(--color-text)',
} as const;

const CHART = {
  primary: '#422B21', primarySoft: '#674331', navy: '#243D5B', blue: '#8fb4c6',
  clay: '#A47C5B', green: '#31845A', amber: '#b7791f', red: '#C64C45', mist: '#b9c6cc',
  grid: '#efe6df', cursor: 'rgba(66,43,33,.06)',
} as const;

const TRF_PALETTE: Record<string, string> = {
  Received: '#F7F5F1', 'In Progress': '#A47C5B', Completed: '#31845A', Cancelled: '#b9c6cc',
};
const ANALYSIS_PALETTE: Record<string, string> = {
  'Pending Assignment': '#F7F5F1', Assigned: '#8fb4c6', 'In Progress': '#422B21',
  Completed: '#31845A', 'Re-test Required': '#b7791f', Cancelled: '#b9c6cc',
};

function StatusBars<T extends string>({ data, palette, linkFor, animate }: {
  data: StatusSlice<T>[];
  palette: Record<string, string>;
  linkFor?: (status: T) => string;
  animate: boolean;
}) {
  const navigate = useNavigate();
  const rows = data.filter((d) => d.count > 0);
  if (rows.length === 0) return <p className="chart-empty">Nothing recorded yet.</p>;
  return (
    <div className="breakdown">
      <div aria-hidden="true">
        <ResponsiveContainer width="100%" height={Math.min(260, rows.length * 34 + 16)}>
          <BarChart data={rows} layout="vertical" margin={{ top: 4, right: 20, bottom: 4, left: 8 }}>
            <CartesianGrid stroke={CHART.grid} horizontal={false} strokeDasharray="4 4" />
            <XAxis type="number" allowDecimals={false} tick={{ fontSize: 11, fill: 'var(--color-text-muted)' }} axisLine={false} tickLine={false} />
            <YAxis type="category" dataKey="status" width={140} tick={{ fontSize: 12, fill: 'var(--color-text)' }} axisLine={false} tickLine={false} />
            <Tooltip contentStyle={TOOLTIP_STYLE} cursor={{ fill: CHART.cursor }} formatter={(v: number) => [v, 'Count']} />
            <Bar dataKey="count" radius={[0, 4, 4, 0]} isAnimationActive={animate} animationDuration={500}>
              {rows.map((row) => <Cell key={row.status} fill={palette[row.status] ?? CHART.primarySoft} />)}
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      </div>
      <ul className="breakdown__legend">
        {rows.map((row) => (
          <li key={row.status}>
            {linkFor ? (
              <button
                type="button"
                className="breakdown__key"
                onClick={() => navigate(linkFor(row.status))}
                aria-label={`${row.status}: ${row.count}. Show the list.`}
              >
                <span className="breakdown__dot" style={{ background: palette[row.status] ?? CHART.primarySoft }} aria-hidden="true" />
                <span className="breakdown__label">{row.status}</span>
                <span className="breakdown__count">{row.count}</span>
              </button>
            ) : (
              <span className="breakdown__key">
                <span className="breakdown__dot" style={{ background: palette[row.status] ?? CHART.primarySoft }} aria-hidden="true" />
                <span className="breakdown__label">{row.status}</span>
                <span className="breakdown__count">{row.count}</span>
              </span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function analystSummary(rows: AnalystResultRow[]): string {
  const sum = rows.reduce((a, r) => ({
    assigned: a.assigned + r.assigned, inProgress: a.inProgress + r.inProgress,
    passed: a.passed + r.passed, failed: a.failed + r.failed, delayed: a.delayed + r.delayed,
  }), { assigned: 0, inProgress: 0, passed: 0, failed: 0, delayed: 0 });
  return `Analyst results across ${rows.length} people: ${sum.assigned} assigned, ${sum.inProgress} in progress, ${sum.passed} passed, ${sum.failed} failed, ${sum.delayed} delayed.`;
}