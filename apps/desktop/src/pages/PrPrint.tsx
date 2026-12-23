import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import type { PurchaseRequestDetail } from '@trf/shared';
import { messageOf } from '../lib/api';
import { useAuth } from '../lib/auth';
import { OfflineNotice } from '../components/OfflineNotice';
import { useServerStatus } from '../lib/server-status';

function ddMMyyyy(value: string | null | undefined): string {
  if (!value) return '';
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00`) : new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString('en-GB').replace(/\//g, '.');
}

export function PrPrint() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { state } = useServerStatus();
  const { employee } = useAuth();
  const [pr, setPr] = useState<PurchaseRequestDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [logoLoaded, setLogoLoaded] = useState(false);
  const [logoError, setLogoError] = useState(false);
  const [printError, setPrintError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const logoRef = useRef<HTMLImageElement>(null);
  const printedAt = useMemo(() => new Date(), []);

  useEffect(() => {
    if (!id) return;
    if (state === 'offline') { setLoading(false); return; }
    let cancelled = false;
    setLoading(true);
    void window.trf.request<PurchaseRequestDetail>({ method: 'GET', path: `/api/prs/${id}` }).then((res) => {
      if (cancelled) return;
      setLoading(false);
      if (!res.ok || !res.data) { setError(messageOf(res.data, 'This PR could not be loaded.')); return; }
      setError(null);
      setPr(res.data);
    });
    return () => { cancelled = true; };
  }, [id, state]);

  useEffect(() => {
    const root = document.documentElement;
    if (error) {
      root.dataset.printError = error;
      root.dataset.printState = 'error';
    } else if (pr && (logoLoaded || logoError)) {
      root.dataset.printState = 'ready';
    } else {
      root.dataset.printState = 'loading';
    }
    return () => { delete root.dataset.printState; delete root.dataset.printError; };
  }, [pr, logoLoaded, logoError, error]);

  async function prepare(): Promise<boolean> {
    if (!pr) return false;
    setPrintError(null);
    if (logoError) { setPrintError('The company logo could not be loaded, so nothing was printed.'); return false; }
    const logged = await window.trf.request({ method: 'POST', path: `/api/prs/${pr.id}/print-log`, body: { format: 'print' } });
    if (!logged.ok) {
      setPrintError(messageOf(logged.data, 'The print could not be recorded, so nothing was printed.'));
      return false;
    }
    try { await logoRef.current?.decode(); } catch { }
    return true;
  }

  async function doPrint() {
    setWorking(true);
    try {
      if (!(await prepare())) return;
      window.print();
    } finally {
      setWorking(false);
    }
  }

  async function saveAsPdf() {
    setWorking(true);
    try {
      if (!pr || !(await prepare())) return;
      const res = await window.trf.printToPDF(pr.id, `PR-${pr.prNumber.replace(/[\\/:*?"<>|]+/g, '-')}.pdf`);
      if (!res.ok) setPrintError(res.message ?? 'The PDF could not be created.');
    } finally {
      setWorking(false);
    }
  }

  if (state === 'offline') return <div className="page"><OfflineNotice /></div>;
  if (loading) return <div className="page"><p className="muted">Loading…</p></div>;
  if (error || !pr) return <div className="page"><p className="error-text">{error ?? 'PR not found.'}</p></div>;

  return (
    <div className="pr-print">
      <div className="pr-sheet">
        {/* 1. Header box: logo, company name, address, phone, email, GSTIN */}
        <div className="pr-form__header pr-form__box">
          <div className="pr-form__logo">
            <img
              ref={logoRef}
              src="./logo.png"
              alt="Kawman ExAct"
              onLoad={() => setLogoLoaded(true)}
              onError={() => setLogoError(true)}
            />
          </div>
          <div className="pr-form__company-details">
            <div className="pr-form__company-name">KAWMAN EXACT INGREDIENTS PRIVATE LIMITED</div>
            <div className="pr-form__address">41, Raghunayakulu Street, Park town, Chennai - 600003</div>
            <div className="pr-form__contact">Ph: 7010480958 | Email: info@kawmanexact.com</div>
            <div className="pr-form__gstin">GSTIN: 33AAICK8938N1ZT</div>
          </div>
        </div>

        {/* 2. Title "PURCHASE REQUEST", with PR Number on the left and Date (DD.MM.YYYY) on the right */}
        <div className="pr-form__title-box pr-form__box">
          <div className="pr-form__title">PURCHASE REQUEST</div>
          <div className="pr-form__title-meta">
            <div><span className="pr-form__label">PR Number:</span> {pr.prNumber}</div>
            <div><span className="pr-form__label">Date:</span> {ddMMyyyy(pr.prDate)}</div>
          </div>
        </div>

        {/* 3. Item table */}
        <div className="pr-form__items pr-form__box">
          <table className="pr-form__item-table">
            <thead>
              <tr>
                <th style={{ width: '5%' }}>Sr. No.</th>
                <th style={{ width: '40%' }}>Item Description</th>
                <th style={{ width: '15%' }}>Vendor</th>
                <th style={{ width: '15%' }}>Supplier</th>
                <th style={{ width: '10%' }}>QTY</th>
                <th style={{ width: '10%' }}>UOM</th>
              </tr>
            </thead>
            <tbody>
              {pr.items.map((item) => (
                <tr key={item.id}>
                  <td style={{ textAlign: 'center' }}>{item.srNo}</td>
                  <td>{item.itemDescription}</td>
                  <td>{item.vendor ?? '—'}</td>
                  <td>{item.supplier ?? '—'}</td>
                  <td style={{ textAlign: 'right' }}>{item.qty.toLocaleString()}</td>
                  <td style={{ textAlign: 'center' }}>{item.uom}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {/* 4. Remarks */}
        <div className="pr-form__remarks pr-form__box">
          <div className="pr-form__label">Remarks:</div>
          <div className="pr-form__remarks-text">{pr.remarks ?? '—'}</div>
        </div>

        {/* 5. Sign-off table */}
        <div className="pr-form__signoff pr-form__box">
          <table className="pr-form__signoff-table">
            <thead>
              <tr>
                <th style={{ width: '20%' }}>Role</th>
                <th style={{ width: '25%' }}>Name</th>
                <th style={{ width: '25%' }}>Designation</th>
                <th style={{ width: '30%' }}>Signature</th>
              </tr>
            </thead>
            <tbody>
              {pr.signoffs.map((signoff) => (
                <tr key={signoff.id}>
                  <td style={{ fontWeight: 600 }}>{signoff.role}</td>
                  <td>{signoff.name ?? ''}</td>
                  <td>{signoff.designation ?? ''}</td>
                  <td style={{ minHeight: '40px' }}>{signoff.signature ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <p className="pr-print__printed-note">
        Printed from the PR system by {employee?.fullName ?? 'Unknown'} on {ddMMyyyy(printedAt.toISOString())}{' '}
        {printedAt.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}
      </p>

      <div className="pr-print__actions no-print">
        {printError && <p className="error-text" role="alert">{printError}</p>}
        <button className="btn btn--primary" onClick={() => void doPrint()} disabled={working}>
          {working ? 'Working…' : 'Print'}
        </button>
        <button className="btn" onClick={() => void saveAsPdf()} disabled={working}>
          Save as PDF
        </button>
        <button className="btn" onClick={() => navigate(`/prs/${pr.id}`)}>
          Back to PR
        </button>
      </div>
    </div>
  );
}