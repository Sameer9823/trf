import { useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import type { PurchaseRequestDetail, PrStatus, EmployeeOption } from '@trf/shared';
import { canAccessPr, canCreatePr, canEditPr, canDeletePr, PR_STATUSES } from '@trf/shared';
import { messageOf } from '../lib/api';
import { useAuth } from '../lib/auth';
import { OverdueBadge, PrStatusBadge, formatDate } from '../components/Badges';
import { OfflineNotice } from '../components/OfflineNotice';
import { Modal } from '../components/Modal';
import { MailCompose } from '../components/MailCompose';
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
  
  // Mail compose modals
  const [showMailCompose, setShowMailCompose] = useState(false);
  const [mailComposeStage, setMailComposeStage] = useState<'submit' | 'gm_approve' | 'director_approve' | 'final_approve' | 'reject' | null>(null);
  const [mailComposeBusy, setMailComposeBusy] = useState(false);
  const [approvalTokens, setApprovalTokens] = useState<{ approveUrl: string; rejectUrl: string } | null>(null);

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

  function getGMEmail(): string {
    // In a real app, this would come from a settings page or employee directory
    // For now, return a placeholder - the user will edit it in the compose modal
    return 'gm@company.com';
  }

  function getDirectorEmail(): string {
    return 'director@company.com';
  }

  async function handleSubmit() {
    if (!employee) return;
    if (currentPr.status !== 'Draft') {
      setActionError('Only Draft PRs can be submitted');
      return;
    }
    
    // Check Zoho connection first
    const zohoRes = await window.trf.request<{ connected: boolean; email: string; needsReconnect: boolean }>({
      method: 'GET', path: '/api/pr-mail/zoho/status',
    });
    if (!zohoRes.ok || !zohoRes.data?.connected) {
      setActionError('You must connect your Zoho mailbox first. Go to Zoho Connect page.');
      return;
    }

    // Create approval tokens
    const tokenRes = await window.trf.request<{ tokens: Array<{ stage: string; action: string; approveUrl: string; rejectUrl: string }> }>({
      method: 'POST',
      path: '/api/pr-mail/create-approval-tokens',
      body: {
        prId: currentPr.id,
        stages: [
          { stage: 'gm_approve', approverEmployeeId: 0, action: 'approve' }, // Will be looked up by email
        ],
      },
    });
    
    if (!tokenRes.ok || !tokenRes.data?.tokens?.[0]) {
      setActionError(messageOf(tokenRes.data, 'Failed to create approval tokens'));
      return;
    }
    
    setApprovalTokens({
      approveUrl: tokenRes.data.tokens[0].approveUrl,
      rejectUrl: tokenRes.data.tokens[0].rejectUrl,
    });
    setMailComposeStage('submit');
    setShowMailCompose(true);
  }

  async function handleApprove(stage: 'gm_approve' | 'director_approve' | 'final_approve') {
    if (!employee) return;
    
    // Check Zoho connection
    const zohoRes = await window.trf.request<{ connected: boolean; email: string; needsReconnect: boolean }>({
      method: 'GET', path: '/api/pr-mail/zoho/status',
    });
    if (!zohoRes.ok || !zohoRes.data?.connected) {
      setActionError('You must connect your Zoho mailbox first.');
      return;
    }

    let tokens = approvalTokens;
    let nextApproverEmail = '';
    
    if (stage === 'gm_approve' || stage === 'director_approve') {
      // Create token for next stage
      const nextStage = stage === 'gm_approve' ? 'director_approve' : 'final_approve';
      nextApproverEmail = stage === 'gm_approve' ? getDirectorEmail() : 'admin@company.com'; // Final approver
      
      const tokenRes = await window.trf.request<{ tokens: Array<{ approveUrl: string; rejectUrl: string }> }>({
        method: 'POST',
        path: '/api/pr-mail/create-approval-tokens',
        body: {
          prId: currentPr.id,
          stages: [
            { stage: nextStage, approverEmployeeId: 0, action: 'approve' },
          ],
        },
      });
      
      if (!tokenRes.ok || !tokenRes.data?.tokens?.[0]) {
        setActionError(messageOf(tokenRes.data, 'Failed to create approval tokens'));
        return;
      }
      
      tokens = {
        approveUrl: tokenRes.data.tokens[0].approveUrl,
        rejectUrl: tokenRes.data.tokens[0].rejectUrl,
      };
    }

    setApprovalTokens(tokens!);
    setMailComposeStage(stage);
    setShowMailCompose(true);
  }

  async function handleReject() {
    if (!employee) return;
    
    const zohoRes = await window.trf.request<{ connected: boolean; email: string; needsReconnect: boolean }>({
      method: 'GET', path: '/api/pr-mail/zoho/status',
    });
    if (!zohoRes.ok || !zohoRes.data?.connected) {
      setActionError('You must connect your Zoho mailbox first.');
      return;
    }

    // For rejection, we need a reason - will be handled in mail compose
    setMailComposeStage('reject');
    setShowMailCompose(true);
  }

  async function sendMail(data: { toEmail: string; ccEmail: string; subject: string; message: string }): Promise<{ success: boolean; error?: string }> {
    setMailComposeBusy(true);
    setActionError(null);
    
    let result: { ok: boolean; error?: string } = { ok: false, error: 'Unknown error' };
    
    try {
      switch (mailComposeStage) {
        case 'submit': {
          result = await window.trf.request({ method: 'POST', path: '/api/pr-mail/send', body: {
            prId: currentPr.id,
            stage: 'submit',
            toEmail: data.toEmail,
            ccEmail: data.ccEmail,
            subject: data.subject,
            message: data.message,
            approveUrl: approvalTokens?.approveUrl,
            rejectUrl: approvalTokens?.rejectUrl,
          }});
          break;
        }
        case 'gm_approve': {
          result = await window.trf.request({ method: 'POST', path: `/api/prs/${currentPr.id}/approve`, body: {
            version: currentPr.version,
            stage: 'gm_approve',
            nextApproverEmail: getDirectorEmail(),
            ccEmail: data.ccEmail,
            subject: data.subject,
            message: data.message,
          }});
          break;
        }
        case 'director_approve': {
          result = await window.trf.request({ method: 'POST', path: `/api/prs/${currentPr.id}/approve`, body: {
            version: currentPr.version,
            stage: 'director_approve',
            nextApproverEmail: 'admin@company.com', // Final approver
            ccEmail: data.ccEmail,
            subject: data.subject,
            message: data.message,
          }});
          break;
        }
        case 'final_approve': {
          result = await window.trf.request({ method: 'POST', path: `/api/prs/${currentPr.id}/approve`, body: {
            version: currentPr.version,
            stage: 'final_approve',
            ccEmail: data.ccEmail,
            subject: data.subject,
            message: data.message,
          }});
          break;
        }
        case 'reject': {
          result = await window.trf.request({ method: 'POST', path: `/api/prs/${currentPr.id}/reject`, body: {
            version: currentPr.version,
            stage: 'final_approve', // Reject goes to final rejection
            reason: data.message, // Use message as reason
            subject: data.subject,
            message: data.message,
          }});
          break;
        }
      }
    } catch (err) {
      result = { ok: false, error: (err as Error).message };
    }
    
    setMailComposeBusy(false);
    
    if (result.ok) {
      setShowMailCompose(false);
      setApprovalTokens(null);
      setMailComposeStage(null);
      void load(); // Reload PR
      return { success: true };
    } else {
      setActionError(result.error ?? 'Failed to send email');
      return { success: false, error: result.error };
    }
  }

  function closeMailCompose() {
    setShowMailCompose(false);
    setApprovalTokens(null);
    setMailComposeStage(null);
  }

  const defaultSubjects: Record<string, string> = {
    submit: `Purchase Request ${currentPr.prNumber} Submitted for Approval`,
    gm_approve: `Purchase Request ${currentPr.prNumber} - GM Approved, Awaiting Director Approval`,
    director_approve: `Purchase Request ${currentPr.prNumber} - Director Approved, Awaiting Final Approval`,
    final_approve: `Purchase Request ${currentPr.prNumber} Approved`,
    reject: `Purchase Request ${currentPr.prNumber} Rejected`,
  };

  const defaultMessages: Record<string, string> = {
    submit: `Dear GM,\n\nPurchase Request ${currentPr.prNumber} dated ${formatDate(currentPr.prDate)} has been submitted for your approval.\n\nPlease review the attached PR and take action.`,
    gm_approve: `Dear Director,\n\nPurchase Request ${currentPr.prNumber} has been approved by GM ${employee?.fullName ?? ''}.\n\nPlease review and approve/reject.`,
    director_approve: `Dear Approver,\n\nPurchase Request ${currentPr.prNumber} has been approved by Director.\n\nPlease review for final approval.`,
    final_approve: `Dear ${currentPr.createdByName ?? 'Requester'},\n\nYour Purchase Request ${currentPr.prNumber} has been approved.`,
    reject: `Dear ${currentPr.createdByName ?? 'Requester'},\n\nYour Purchase Request ${currentPr.prNumber} has been rejected.\n\nReason: ${currentPr.rejectionReason ?? 'See email for details.'}`,
  };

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
          
          {/* Submit button - only for Draft PRs created by current user */}
          {employee && currentPr.status === 'Draft' && currentPr.createdBy === employee.id && (
            <button className="btn btn--primary" onClick={handleSubmit} disabled={mailComposeBusy}>
              Submit for Approval
            </button>
          )}
          
          {/* GM Approve button */}
          {employee && currentPr.status === 'Submitted' && !currentPr.gmApproverId && ['Admin', 'GM'].includes(employee.role) && (
            <button className="btn btn--primary" onClick={() => handleApprove('gm_approve')} disabled={mailComposeBusy}>
              Approve as GM
            </button>
          )}
          
          {/* Director Approve button */}
          {employee && currentPr.status === 'Submitted' && currentPr.gmApproverId && !currentPr.directorApproverId && ['Admin', 'GM', 'Manager'].includes(employee.role) && (
            <button className="btn btn--primary" onClick={() => handleApprove('director_approve')} disabled={mailComposeBusy}>
              Approve as Director
            </button>
          )}
          
          {/* Final Approve button */}
          {employee && currentPr.status === 'Submitted' && currentPr.directorApproverId && !currentPr.finalApproverId && ['Admin', 'GM'].includes(employee.role) && (
            <button className="btn btn--primary" onClick={() => handleApprove('final_approve')} disabled={mailComposeBusy}>
              Final Approve
            </button>
          )}
          
          {/* Reject button */}
          {employee && currentPr.status === 'Submitted' && ['Admin', 'GM', 'Manager'].includes(employee.role) && (
            <button className="btn btn--danger" onClick={handleReject} disabled={mailComposeBusy}>
              Reject
            </button>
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

      {showMailCompose && mailComposeStage && (
        <Modal
          open={true}
          onClose={closeMailCompose}
          title={`Send Email: PR ${currentPr.prNumber} - ${mailComposeStage.replace('_', ' ').toUpperCase()}`}
          busy={mailComposeBusy}
        >
          <MailCompose
            pr={currentPr}
            stage={mailComposeStage}
            defaultTo={mailComposeStage === 'submit' ? getGMEmail() : 
                       mailComposeStage === 'gm_approve' ? getDirectorEmail() : 
                       mailComposeStage === 'director_approve' ? 'admin@company.com' : 
                       currentPr.createdByEmail ?? ''}
            defaultCc={undefined}
            defaultSubject={defaultSubjects[mailComposeStage]}
            defaultMessage={defaultMessages[mailComposeStage]}
            approveUrl={approvalTokens?.approveUrl}
            rejectUrl={approvalTokens?.rejectUrl}
            finalStatus={mailComposeStage === 'final_approve' ? 'Approved' : mailComposeStage === 'reject' ? 'Rejected' : undefined}
            rejectionReason={currentPr.rejectionReason ?? undefined}
            onSend={sendMail}
            onCancel={closeMailCompose}
            busy={mailComposeBusy}
          />
        </Modal>
      )}
    </div>
  );
}