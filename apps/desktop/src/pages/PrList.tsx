import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import type { Customer, Department, EmployeeOption, PrStatus, PurchaseRequestListItem, PurchaseRequestListPage, PrSortField } from '@trf/shared';
import { DEFAULT_PR_FILTERS, PR_STATUSES, PR_SORT_FIELDS, canAccessPr, canCreatePr, canDeletePr } from '@trf/shared';
import { messageOf } from '../lib/api';
import { useAuth } from '../lib/auth';
import { OfflineNotice } from '../components/OfflineNotice';
import { PrStatusBadge, formatDate } from '../components/Badges';
import { ExportButton } from '../components/ExportButton';
import { Modal } from '../components/Modal';
import { useServerStatus } from '../lib/server-status';
import { Icons } from '../components/Icons';

interface ColumnDef {
  field: PrSortField | null;
  label: string;
  className?: string;
  alwaysVisible: boolean;
}

const ALL_COLUMNS: ColumnDef[] = [
  { field: 'prNumber', label: 'PR No.', alwaysVisible: true },
  { field: 'firstSrNo', label: 'Sr.', alwaysVisible: true },
  { field: 'firstItemDescription', label: 'Item Description', alwaysVisible: true },
  { field: 'firstVendor', label: 'Vendor', alwaysVisible: true },
  { field: 'firstSupplier', label: 'Supplier', alwaysVisible: false },
  { field: 'firstQty', label: 'QTY', alwaysVisible: true },
  { field: 'firstUom', label: 'UOM', alwaysVisible: true },
  { field: 'prDate', label: 'Date', alwaysVisible: true },
  { field: null, label: 'Status', alwaysVisible: true },
  { field: 'remarks', label: 'Remarks', alwaysVisible: false },
  { field: 'createdByName', label: 'Created By', alwaysVisible: false },
  { field: 'createdAt', label: 'Created At', alwaysVisible: false },
  { field: null, label: 'Mail', alwaysVisible: true },
];

export function PrList() {
  const { state } = useServerStatus();
  const { can, employee } = useAuth();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();

  const [data, setData] = useState<PurchaseRequestListPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [employees, setEmployees] = useState<EmployeeOption[]>([]);
  const [hiddenCols, setHiddenCols] = useState<Set<string>>(() => {
    const saved = typeof localStorage !== 'undefined' ? localStorage.getItem('prListHiddenColumns') : null;
    if (saved) { try { return new Set(JSON.parse(saved) as string[]); } catch { } }
    return new Set<string>();
  });
  const [showColumnToggle, setShowColumnToggle] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<PurchaseRequestListItem | null>(null);
  const [confirmDeleteText, setConfirmDeleteText] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [showFilters, setShowFilters] = useState(false);

  const canEditAny = employee ? canCreatePr(employee) : false;
  const canDeleteAny = employee ? canDeletePr(employee) : false;

  const columns = useMemo(
    () => ALL_COLUMNS.filter((c) => c.alwaysVisible || !hiddenCols.has(c.label)),
    [hiddenCols],
  );

  const toggleColumn = (label: string) => {
    const next = new Set(hiddenCols);
    if (next.has(label)) next.delete(label); else next.add(label);
    setHiddenCols(next);
    if (typeof localStorage !== 'undefined') localStorage.setItem('prListHiddenColumns', JSON.stringify([...next]));
  };

  const showAllColumns = () => {
    setHiddenCols(new Set<string>());
    if (typeof localStorage !== 'undefined') localStorage.removeItem('prListHiddenColumns');
  };

  const toggleDelete = (pr: PurchaseRequestListItem) => {
    setDeleteTarget(pr);
    setConfirmDeleteText('');
  };

  const confirmDelete = async () => {
    const pr = deleteTarget;
    if (!pr) return;
    setDeleting(true);
    const res = await window.trf.request<{ ok: true }>({ method: 'DELETE', path: `/api/prs/${pr.id}` });
    setDeleting(false);
    if (res.ok) {
      setData((prev) => prev ? { ...prev, items: prev.items.filter((t) => t.id !== pr.id), total: prev.total - 1 } : prev);
      setError(null);
      setDeleteTarget(null);
    } else {
      setError(messageOf(res.data, 'This PR could not be deleted.'));
    }
  };

  const filters = useMemo(() => ({
    search: params.get('search') ?? DEFAULT_PR_FILTERS.search,
    status: (params.get('status') ? params.get('status')!.split(',') : []) as PrStatus[],
    dateFrom: params.get('dateFrom') ?? undefined,
    dateTo: params.get('dateTo') ?? undefined,
    page: Number(params.get('page') ?? 1),
  }), [params]);

  const setFilter = useCallback((key: string, value: string | null) => {
    const next = new URLSearchParams(params);
    if (value === null || value === '' || value === 'false') next.delete(key);
    else next.set(key, value);
    next.delete('page');
    setParams(next, { replace: true });
  }, [params, setParams]);

  const toggleMulti = (key: 'status', value: string, current: string[]) => {
    const next = current.includes(value) ? current.filter((v) => v !== value) : [...current, value];
    setFilter(key, next.join(','));
  };

  const setPage = (page: number) => {
    const next = new URLSearchParams(params);
    if (page <= 1) next.delete('page'); else next.set('page', String(page));
    setParams(next, { replace: true });
  };

  useEffect(() => {
    let cancelled = false;

    Promise.all([
      window.trf.request<{ items: Customer[] }>({ method: 'GET', path: '/api/lookups/customers' }),
      window.trf.request<{ items: Department[] }>({ method: 'GET', path: '/api/departments' }),
      window.trf.request<{ items: EmployeeOption[] }>({ method: 'GET', path: '/api/lookups/employees' }),
    ]).then(([customersRes, departmentsRes, employeesRes]) => {
      if (cancelled) return;
      const customersData = customersRes.ok && customersRes.data ? customersRes.data.items : [];
      const departmentsData = departmentsRes.ok && departmentsRes.data ? departmentsRes.data.items : [];
      const employeesData = employeesRes.ok && employeesRes.data ? employeesRes.data.items : [];

      setCustomers(customersData);
      setDepartments(departmentsData);
      setEmployees(employeesData);
    }).catch(() => {
    });

    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (state === 'offline') { setLoading(false); return; }
    let cancelled = false;
    setLoading(true);
    const params = new URLSearchParams();
    params.set('page', String(filters.page));
    params.set('pageSize', '25');
    if (filters.search.trim()) params.set('search', filters.search.trim());
    if (filters.status.length) params.set('status', filters.status.join(','));
    if (filters.dateFrom) params.set('dateFrom', filters.dateFrom);
    if (filters.dateTo) params.set('dateTo', filters.dateTo);
    params.set('sortBy', 'prDate');
    params.set('sortDir', 'desc');
    window.trf.request<PurchaseRequestListPage>({ method: 'GET', path: `/api/prs?${params.toString()}` })
      .then((res) => {
        if (cancelled) return;
        setLoading(false);
        if (!res.ok || !res.data) {
          setError(res.status === 0 ? 'Company server is unavailable. Please connect to the company network.' : messageOf(res.data, 'PRs could not be loaded.'));
          setData(null);
          return;
        }
        setError(null);
        setData(res.data);
      })
      .catch((err) => {
        if (cancelled) return;
        setLoading(false);
        setError(err.message ?? 'PRs could not be loaded.');
        setData(null);
      });
    return () => { cancelled = true; };
  }, [filters, state]);

  if (state === 'offline') return <div className="page page--wide"><OfflineNotice /></div>;

  const activeFilterCount = [
    filters.search, filters.dateFrom, filters.dateTo,
  ].filter(Boolean).length + filters.status.length;

  return (
    <div className="page page--wide">
      <div className="page__head">
        <h1>Purchase Requests</h1>
        <div className="row">
          {can('pr.create') && <a className="btn btn--primary" href="#/prs/new">New PR</a>}
        </div>
      </div>

      <div className="filters">
        <input
          placeholder="Search PR No., item description, remarks"
          value={filters.search}
          onChange={(e) => setFilter('search', e.target.value)}
          aria-label="Search PRs"
        />
        <button className="btn" onClick={() => setShowFilters((v) => !v)}>
          Filters{activeFilterCount > 0 ? ` (${activeFilterCount})` : ''}
        </button>
        <div className="col-toggle">
          <button className="btn" onClick={() => setShowColumnToggle((v) => !v)} aria-label="Toggle column visibility">
            Columns
          </button>
        </div>
        {activeFilterCount > 0 && (
          <button className="btn btn--ghost" onClick={() => setParams(new URLSearchParams(), { replace: true })}>Clear</button>
        )}
      </div>

      {showColumnToggle && (
        <div className="col-toggle__panel">
          <button className="btn btn--ghost" onClick={showAllColumns}>Show all columns</button>
          {ALL_COLUMNS.filter((c) => !c.alwaysVisible).map((c) => (
            <label key={c.label} className="col-toggle__item">
              <input type="checkbox"
                checked={!hiddenCols.has(c.label)}
                onChange={() => toggleColumn(c.label)}
              />
              {c.label}
            </label>
          ))}
        </div>
      )}

      {showFilters && (
        <div className="filters filters--panel">
          <div className="filters__group">
            <span className="filters__label">Status</span>
            <div className="chips">
              {PR_STATUSES.map((s) => (
                <button key={s} className={`chip ${filters.status.includes(s) ? 'chip--on' : ''}`}
                  onClick={() => toggleMulti('status', s, filters.status)}>{s}</button>
              ))}
            </div>
          </div>
          <div className="filters__group filters__row">
            <label>PR date from<input type="date" value={filters.dateFrom ?? ''} onChange={(e) => setFilter('dateFrom', e.target.value)} /></label>
            <label>PR date to<input type="date" value={filters.dateTo ?? ''} onChange={(e) => setFilter('dateTo', e.target.value)} /></label>
          </div>
        </div>
      )}

      {error && <p className="error-text" role="alert">{error}</p>}

      <div className="table-wrap">
        <table className="table table--wide">
          <thead>
            <tr>
              {columns.map((column) => (
                <th key={column.label} className={column.className}>
                  {column.field ? (
                    <button className="th-sort" onClick={() => {}}>
                      {column.label}
                    </button>
                  ) : column.label}
                </th>
              ))}
              <th className="col-actions" aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {loading && <tr><td colSpan={columns.length + 1} className="muted">Loading…</td></tr>}
            {!loading && data && data.items.length === 0 && (
              <tr><td colSpan={columns.length + 1} className="muted">
                No PRs match these filters. Clear the filters, or create the first PR.
              </td></tr>
            )}
            {!loading && data?.items.map((pr) => <PrRow key={pr.id} pr={pr} columns={columns} canEditAny={canEditAny} canDeleteAny={canDeleteAny} onDelete={() => toggleDelete(pr)} navigate={navigate} />)}
          </tbody>
        </table>
      </div>

      {data && (
        <div className="pager">
          <span className="muted">{data.total} PR(s) · page {data.page} of {data.pageCount}</span>
          <span className="row">
            <button className="btn" disabled={data.page <= 1}
              onClick={() => setPage(data.page - 1)}>Previous</button>
            <button className="btn" disabled={data.page >= data.pageCount}
              onClick={() => setPage(data.page + 1)}>Next</button>
          </span>
        </div>
      )}

      {deleteTarget && (
        <Modal
          open={true}
          onClose={() => !deleting && setDeleteTarget(null)}
          title={`Delete PR ${deleteTarget.prNumber}?`}
          busy={deleting}
        >
          <p className="muted">This cannot be undone. Enter the PR number to confirm.</p>
          <input
            value={confirmDeleteText}
            onChange={(e) => setConfirmDeleteText(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') !deleting && confirmDelete(); }}
            placeholder={deleteTarget.prNumber}
            className={confirmDeleteText !== deleteTarget.prNumber ? 'field--error' : undefined}
            disabled={deleting}
          />
          <div className="modal__actions">
            <button className="btn" type="button" disabled={deleting} onClick={() => setDeleteTarget(null)}>Cancel</button>
            <button
              className="btn btn--danger"
              disabled={deleting || confirmDeleteText !== deleteTarget.prNumber}
              onClick={confirmDelete}
            >Delete</button>
          </div>
          {error && <p className="error-text">{error}</p>}
        </Modal>
      )}
    </div>
  );
}

function PrRow({ pr, columns, canEditAny, canDeleteAny, onDelete, navigate }: {
  pr: PurchaseRequestListItem; columns: ColumnDef[]; canEditAny: boolean; canDeleteAny: boolean;
  onDelete: () => void; navigate: ReturnType<typeof useNavigate>;
}) {
  const canDelete = canDeleteAny && pr.status === 'Draft';
  const showEdit = canEditAny && pr.status === 'Draft';

  function handleRowClick(e: React.MouseEvent) {
    const target = e.target as HTMLElement;
    if (target.closest('a') || target.closest('button')) {
      return;
    }
    navigate(`/prs/${pr.id}`);
  }

  const rawCell = (column: ColumnDef): { node: ReactNode; text: string | null } => {
    switch (column.label) {
      case 'PR No.':
        return { node: <a className="link nowrap" href={`#/prs/${pr.id}`}>{pr.prNumber}</a>, text: null };
      case 'Sr.':
        return { node: <span className="nowrap">{pr.firstSrNo ?? '—'}</span>, text: pr.firstSrNo?.toString() ?? null };
      case 'Item Description':
        return { node: <span className="muted-cell truncate" title={pr.firstItemDescription ?? ''}>{pr.firstItemDescription ?? '—'}</span>, text: pr.firstItemDescription };
      case 'Vendor':
        return { node: <span className="muted-cell">{pr.firstVendor ?? '—'}</span>, text: pr.firstVendor };
      case 'Supplier':
        return { node: <span className="muted-cell">{pr.firstSupplier ?? '—'}</span>, text: pr.firstSupplier ?? null };
      case 'QTY':
        return { node: <span className="nowrap">{pr.firstQty?.toLocaleString() ?? '—'}</span>, text: pr.firstQty?.toString() ?? null };
      case 'UOM':
        return { node: <span className="nowrap">{pr.firstUom ?? '—'}</span>, text: pr.firstUom ?? null };
      case 'Date':
        return { node: <span className="nowrap">{formatDate(pr.prDate)}</span>, text: null };
      case 'Status':
        return { node: <PrStatusBadge status={pr.status} />, text: null };
      case 'Remarks':
        return { node: <span className="muted-cell">{pr.remarks ?? '—'}</span>, text: pr.remarks };
      case 'Created By':
        return { node: <span className="muted-cell">{pr.createdByName ?? '—'}</span>, text: pr.createdByName };
      case 'Created At':
        return { node: <span className="nowrap">{formatDate(pr.createdAt)}</span>, text: null };
      case 'Mail':
        return { 
          node: (
            <button 
              className="btn-icon" 
              onClick={(e) => { e.stopPropagation(); navigate(`/prs/${pr.id}`); }} 
              aria-label="View PR details" 
              title="View Details"
            >
              {Icons.mail}
            </button>
          ), 
          text: null 
        };
      default:
        return { node: null, text: null };
    }
  };

  const cellContent = (column: ColumnDef) => {
    const { node, text } = rawCell(column);
    if (!node) return null;
    if (!text) return node;
    return <span className="truncate" title={text}>{node}</span>;
  };

  return (
    <tr onClick={handleRowClick} style={{ cursor: 'pointer' }}>
      {columns.map((column) => (
        <td key={column.label} className={column.className}>
          {cellContent(column)}
        </td>
      ))}
      <td className="col-actions">
        <div className="table-actions">
          {showEdit && (
            <a className="btn-icon" href={`#/prs/${pr.id}/edit`} aria-label="Edit PR" title="Edit">
              <span aria-hidden>✏</span>
            </a>
          )}
          {canDelete && (
            <button className="btn-icon btn-icon--danger" aria-label="Delete PR" title="Delete" onClick={onDelete}>
              <span aria-hidden>✕</span>
            </button>
          )}
        </div>
      </td>
    </tr>
  );
}