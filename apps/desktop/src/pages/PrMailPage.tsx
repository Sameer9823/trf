import { useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import type { PurchaseRequestDetail } from '@trf/shared';
import { canAccessPr, PR_STATUSES } from '@trf/shared';
import { messageOf } from '../lib/api';
import { useAuth } from '../lib/auth';
import { OfflineNotice } from '../components/OfflineNotice';
import { Field } from '../components/Fields';
import { formatDate } from '../components/Badges';
import { Icons } from '../components/Icons';

interface MailComposeResult {
  ok: boolean;
  error?: string;
}

export function PrMailPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { employee } = useAuth();

  const [pr, setPr] = useState<PurchaseRequestDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pdfReady, setPdfReady] = useState(false);

  const [toEmail, setToEmail] = useState('');
  const [ccEmail, setCcEmail] = useState('');
  const [subject, setSubject] = useState('');
  const [message, setMessage] = useState('');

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

  if (loading) return <div className="page"><p className="muted">Loading…</p></div>;
  if (error || !pr) return <div className="page"><p className="error-text">{error ?? 'PR not found.'}</p></div>;

  const currentPr = pr;
  const gmEmail = 'gm@company.com';

  useEffect(() => {
    if (!toEmail) setToEmail(gmEmail);
    if (!subject) setSubject(`Purchase Request ${currentPr.prNumber} - Action Required`);
    if (!message) {
      setMessage(`Dear Team,\n\nPurchase Request ${currentPr.prNumber} dated ${formatDate(currentPr.prDate)} requires your action.\n\nRemarks: ${currentPr.remarks ?? '—'}\n\nItems:\n${currentPr.items.map((item, i) => `${i + 1}. ${item.itemDescription} - Qty: ${item.qty} ${item.uom}`).join('\n')}\n\nPlease review and take action.\n\nRegards,\n${employee?.fullName ?? 'TRF System'}`);
    }
  }, [currentPr, employee, toEmail, subject, message]);

  async function generatePdf() {
    setBusy(true);
    try {
      await window.trf.downloadBlob(`/api/prs/${id}/pdf`, `PR-${currentPr.prNumber.replace(/[\\/:*?"<>|]/g, '-')}.pdf`);
      setPdfReady(true);
    } catch (err) {
      setError((err as Error).message || 'PDF generation failed.');
    } finally {
      setBusy(false);
    }
  }

  async function sendMail(stage: 'submit' | 'gm_approve' | 'director_approve' | 'final_approve' | 'reject') {
    if (!toEmail.trim()) { setError('Recipient email is required.'); return; }
    if (!subject.trim()) { setError('Subject is required.'); return; }
    setBusy(true);
    setError(null);

    try {
      const body: any = {
        prId: currentPr.id,
        stage,
        toEmail: toEmail.trim(),
        ccEmail: ccEmail.trim() || undefined,
        subject,
        message,
      };

      if (stage === 'gm_approve' || stage === 'director_approve') {
        const tokenRes = await window.trf.request<{ tokens: Array<{ stage: string; action: string; approveUrl: string; rejectUrl: string }> }>({
          method: 'POST',
          path: '/api/pr-mail/create-approval-tokens',
          body: {
            prId: currentPr.id,
            stages: [
              { stage: stage === 'gm_approve' ? 'gm_approve' : 'director_approve', approverEmployeeId: 0, action: 'approve' },
              { stage: stage === 'gm_approve' ? 'gm_approve' : 'director_approve', approverEmployeeId: 0, action: 'reject' },
            ],
          },
        });
        if (!tokenRes.ok || !tokenRes.data?.tokens?.[0]) {
          setError(messageOf(tokenRes.data, 'Failed to create approval tokens.'));
          setBusy(false);
          return;
        }
        body.approveUrl = tokenRes.data.tokens[0].approveUrl;
        body.rejectUrl = tokenRes.data.tokens[0].rejectUrl;
      }

      if (stage === 'final_approve' || stage === 'reject') {
        body.finalStatus = stage === 'final_approve' ? 'Approved' : 'Rejected';
      }

      const res = await window.trf.request<MailComposeResult>({ method: 'POST', path: '/api/pr-mail/send', body });
      if (!res.ok) {
        setError(messageOf(res.data, 'Failed to send email.'));
        setBusy(false);
        return;
      }

      navigate(`/prs/${currentPr.id}`, { replace: true });
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  const itemRows = currentPr.items.map((item, i) => (
    <tr key={item.id}>
      <td>{i + 1}</td>
      <td>{item.itemDescription}</td>
      <td>{item.vendor ?? '—'}</td>
      <td>{item.supplier ?? '—'}</td>
      <td>{item.qty.toLocaleString()}</td>
      <td>{item.uom}</td>
    </tr>
  ));

  const signoffRows = currentPr.signoffs.map((s) => (
    <tr key={s.id}>
      <td>{s.role}</td>
      <td>{s.name ?? '—'}</td>
      <td>{s.designation ?? '—'}</td>
      <td>{s.signature ?? '—'}</td>
      <td>{s.signedAt ? formatDate(s.signedAt) : '—'}</td>
    </tr>
  ));

  return (
    <div className="page page--wide">
      <nav className="page__nav">
        <a href="#/prs" className="btn btn--ghost">{Icons.chevronLeft} Back to PR List</a>
        <a href={`#/prs/${currentPr.id}`} className="btn btn--ghost">{Icons.eye} View PR</a>
      </nav>

      <div className="page__head">
        <h1>
          {Icons.mail} Send Mail: PR {currentPr.prNumber}
          <span className="status-badge" style={{ textTransform: 'uppercase' }}>{currentPr.status}</span>
        </h1>
      </div>

      {error && <div className="notice notice--error" role="alert"><p className="error-text">{error}</p></div>}

      <section className="card">
        <header className="card__head"><h2>Purchase Request Details</h2></header>
        <dl className="facts facts--wide">
          <dt>PR No.</dt><dd>{currentPr.prNumber}</dd>
          <dt>Date</dt><dd>{formatDate(currentPr.prDate)}</dd>
          <dt>Status</dt><dd>{currentPr.status}</dd>
          <dt>Remarks</dt><dd className="pre">{currentPr.remarks ?? '—'}</dd>
          <dt>Created By</dt><dd>{currentPr.createdByName ?? '—'}</dd>
          <dt>Created At</dt><dd>{formatDate(currentPr.createdAt)}</dd>
        </dl>
      </section>

      <section className="card">
        <header className="card__head"><h2>Items ({currentPr.items.length})</h2></header>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Sr. No.</th><th>Item Description</th><th>Vendor</th><th>Supplier</th><th>QTY</th><th>UOM</th>
              </tr>
            </thead>
            <tbody>{itemRows}</tbody>
          </table>
        </div>
      </section>

      <section className="card">
        <header className="card__head"><h2>Compose Email</h2></header>
        <form onSubmit={(e) => { e.preventDefault(); sendMail('submit'); }}>
          <Field htmlFor="mail-to" label="To" error={!toEmail.trim() ? 'Recipient email is required.' : undefined} className="field--grow">
            <input
              id="mail-to"
              type="email"
              required
              disabled={busy}
              value={toEmail}
              onChange={(e) => setToEmail(e.target.value)}
              placeholder="gm@company.com"
            />
            <span className="field-hint">GM email auto-filled. Change if needed.</span>
          </Field>

          <Field htmlFor="mail-cc" label="CC" className="field--grow">
            <input
              id="mail-cc"
              type="email"
              disabled={busy}
              value={ccEmail}
              onChange={(e) => setCcEmail(e.target.value)}
              placeholder="cc@company.com (optional)"
            />
            <span className="field-hint">Optional carbon copy recipients.</span>
          </Field>

          <Field htmlFor="mail-subject" label="Subject" error={!subject.trim() ? 'Subject is required.' : undefined} className="field--grow">
            <input
              id="mail-subject"
              required
              disabled={busy}
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              placeholder="Email subject"
            />
          </Field>

          <Field htmlFor="mail-message" label="Message" className="field--grow">
            <textarea
              id="mail-message"
              disabled={busy}
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              rows={10}
              placeholder="Email message"
            />
          </Field>

          <div className="card__foot">
            <div className="row">
              <button type="button" className="btn" disabled={busy} onClick={generatePdf}>
                {busy ? 'Generating PDF…' : Icons.download + ' Generate PDF'}
              </button>
              {pdfReady && (
                <span className="notice notice--info" style={{ display: 'inline-block', marginLeft: 12, padding: 4, fontSize: 12 }}>
                  PDF ready — will be attached to email
                </span>
              )}
              <button type="button" className="btn btn--outline" onClick={() => sendMail('gm_approve')} disabled={busy}>
                Send with Approve/Reject Links
              </button>
              <button type="submit" className="btn btn--primary" disabled={busy}>
                {busy ? 'Sending…' : 'Send Email'}
              </button>
            </div>
            <p className="field-hint" style={{ marginTop: 8, fontSize: 12 }}>
              The PR PDF is automatically attached to every email sent from this page.
            </p>
          </div>
        </form>
      </section>

      {currentPr.signoffs.length > 0 && (
        <section className="card">
          <header className="card__head"><h2>Sign-off History</h2></header>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Role</th><th>Name</th><th>Designation</th><th>Signature</th><th>Date</th>
                </tr>
              </thead>
              <tbody>{signoffRows}</tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
