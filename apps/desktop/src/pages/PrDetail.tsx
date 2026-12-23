import { useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import type { PurchaseRequestDetail, PrStatus } from '@trf/shared';
import { canAccessPr, canCreatePr, canEditPr, canDeletePr, PR_STATUSES } from '@trf/shared';
import { messageOf } from '../lib/api';
import { useAuth } from '../lib/auth';
import { OverdueBadge, PrStatusBadge, formatDate } from '../components/Badges';
import { OfflineNotice } from '../components/OfflineNotice';
import { Modal } from '../components/Modal';
import { useServerStatus } from '../lib/server-status';

export function PrDetailPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { state } = useServerStatus();
  const { can, employee } = useAuth();

  const [pr, setPr] = useState<PurchaseRequestDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  const [confirmDeleteText, setConfirmDeleteText] = useState('');
  const [deleting, setDeleting] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await window.trf.request<PurchaseRequestDetail>({ method: 'GET', path: `/api/prs/${id}` });
      setLoading(false);
      if (!res.ok || !res.data) { setError(messageOf(res.data, 'This PR could not be loaded.')); return; }
      setError(null);
      setPr(res.data);
    } catch (err) {
      setLoading(false);
      setError((err as Error).message);
    }
  }, [id]);

  useEffect(() => { void load(); }, [load]);

  if (state === 'offline') return <div className="page"><OfflineNotice /></div>;
  if (loading) return <div className="page"><p className="muted">Loading…</p></div>;
  if (error || !pr) return <div className="page"><p className="error-text">{error ?? 'PR not found.'}</p></div>;

  const currentPr = pr;
  const canEdit = employee ? canEditPr(employee, currentPr) : false;
  const canDelete = employee && canDeletePr(employee, currentPr) && currentPr.status === 'Draft';
  const isDraft = currentPr.status === 'Draft';

  async function doDelete() {
    setDeleting(true);
    setActionError(null);
    const res = await window.trf.request<{ ok: true }>({ method: 'DELETE', path: `/api/prs/${currentPr.id}` });
    setDeleting(false);
    if (res.ok) {
      navigate('/prs');
    } else {
      setActionError(messageOf(res.data, 'This PR could not be deleted.'));
    }
  }

  return (
    <div className="page page--wide">
      <div className="page__head">
        <h1>
          {currentPr.prNumber}
          <PrStatusBadge status={currentPr.status} />
        </h1>
        <div className="row">
          {canEdit && <a className="btn" href={`#/prs/${currentPr.id}/edit`}>Edit</a>}
          {canDelete && (
            <button className="btn btn--danger" onClick={() => { setConfirmDeleteText(''); setDeleteConfirm(true); }}>Delete</button>
          )}
          <a className="btn" href="#/prs">Back to list</a>
        </div>
      </div>

      {actionError && (
        <div className="notice notice--error" role="alert">
          <p className="error-text">{actionError}</p>
        </div>
      )}

      <section className="card">
        <header className="card__head">
          <h2>Purchase Request Details</h2>
        </header>
        <dl className="facts facts--wide">
          <dt>PR No.</dt><dd>{currentPr.prNumber}</dd>
          <dt>Date</dt><dd>{formatDate(currentPr.prDate)}</dd>
          <dt>Status</dt><dd><PrStatusBadge status={currentPr.status} /></dd>
          <dt>Remarks</dt><dd className="pre">{currentPr.remarks ?? '—'}</dd>
          <dt>Created By</dt><dd>{currentPr.createdByName ?? '—'}</dd>
          <dt>Created At</dt><dd>{formatDate(currentPr.createdAt)}</dd>
          <dt>Updated At</dt><dd>{formatDate(currentPr.updatedAt)}</dd>
        </dl>
      </section>

      <section className="card">
        <header className="card__head">
          <h2>Items ({currentPr.items.length})</h2>
        </header>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Sr. No.</th>
                <th>Item Description</th>
                <th>Vendor</th>
                <th>Supplier</th>
                <th>QTY</th>
                <th>UOM</th>
              </tr>
            </thead>
            <tbody>
              {currentPr.items.map((item) => (
                <tr key={item.id}>
                  <td>{item.srNo}</td>
                  <td>{item.itemDescription}</td>
                  <td>{item.vendor ?? '—'}</td>
                  <td>{item.supplier ?? '—'}</td>
                  <td>{item.qty.toLocaleString()}</td>
                  <td>{item.uom}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="card">
        <header className="card__head">
          <h2>Sign-off</h2>
        </header>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Role</th>
                <th>Name</th>
                <th>Designation</th>
                <th>Signature</th>
                <th>Date</th>
              </tr>
            </thead>
            <tbody>
              {currentPr.signoffs.map((signoff) => (
                <tr key={signoff.id}>
                  <td>{signoff.role}</td>
                  <td>{signoff.name ?? '—'}</td>
                  <td>{signoff.designation ?? '—'}</td>
                  <td>{signoff.signature ?? '—'}</td>
                  <td>{signoff.signedAt ? formatDate(signoff.signedAt) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {deleteConfirm && (
        <Modal
          open={true}
          onClose={() => !deleting && setDeleteConfirm(false)}
          title={`Delete PR ${currentPr.prNumber}?`}
          busy={deleting}
        >
          <p className="muted">This cannot be undone. Enter the PR number to confirm.</p>
          <input
            value={confirmDeleteText}
            onChange={(e) => setConfirmDeleteText(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') !deleting && doDelete(); }}
            placeholder={currentPr.prNumber}
            className={confirmDeleteText !== currentPr.prNumber ? 'field--error' : undefined}
            disabled={deleting}
          />
          <div className="modal__actions">
            <button className="btn" type="button" disabled={deleting} onClick={() => setDeleteConfirm(false)}>Cancel</button>
            <button
              className="btn btn--danger"
              disabled={deleting || confirmDeleteText !== currentPr.prNumber}
              onClick={doDelete}
            >Delete</button>
          </div>
          {actionError && <p className="error-text">{actionError}</p>}
        </Modal>
      )}
    </div>
  );
}