import { FormEvent, useEffect, useState } from 'react';
import type { PurchaseRequestDetail, EmployeeOption } from '@trf/shared';
import { messageOf } from '../lib/api';
import { Field, FieldLock } from './Fields';
import type { FieldOwner } from './Fields';

interface MailComposeProps {
  pr: PurchaseRequestDetail;
  stage: 'submit' | 'gm_approve' | 'director_approve' | 'final_approve' | 'reject';
  defaultTo: string;
  defaultCc?: string;
  defaultSubject: string;
  defaultMessage: string;
  approveUrl?: string;
  rejectUrl?: string;
  finalStatus?: 'Approved' | 'Rejected';
  rejectionReason?: string;
  onSend: (data: {
    toEmail: string;
    ccEmail: string;
    subject: string;
    message: string;
  }) => Promise<{ success: boolean; error?: string }>;
  onCancel: () => void;
  busy: boolean;
}

export function MailCompose({
  pr,
  stage,
  defaultTo,
  defaultCc,
  defaultSubject,
  defaultMessage,
  approveUrl,
  rejectUrl,
  finalStatus,
  rejectionReason,
  onSend,
  onCancel,
  busy,
}: MailComposeProps) {
  const [toEmail, setToEmail] = useState(defaultTo);
  const [ccEmail, setCcEmail] = useState(defaultCc ?? '');
  const [subject, setSubject] = useState(defaultSubject);
  const [message, setMessage] = useState(defaultMessage);
  const [error, setError] = useState<string | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});

  useEffect(() => {
    setToEmail(defaultTo);
    setCcEmail(defaultCc ?? '');
    setSubject(defaultSubject);
    setMessage(defaultMessage);
  }, [defaultTo, defaultCc, defaultSubject, defaultMessage]);

  const stageLabels: Record<string, string> = {
    submit: 'Submission to GM',
    gm_approve: 'GM Approval to Director',
    director_approve: 'Director Approval',
    final_approve: 'Final Approval to Requester',
    reject: 'Rejection to Requester',
  };

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setFields({});

    const localFields: Record<string, string> = {};
    if (!toEmail.trim()) localFields.toEmail = 'Recipient email is required.';
    if (!subject.trim()) localFields.subject = 'Subject is required.';

    if (Object.keys(localFields).length) {
      setFields(localFields);
      setError('Please fix the highlighted fields.');
      return;
    }

    const result = await onSend({ toEmail: toEmail.trim(), ccEmail: ccEmail.trim(), subject, message });
    if (!result.success) {
      setError(result.error ?? 'Failed to send email');
    }
  }

  const isReadOnly = busy;

  return (
    <div className="mail-compose">
      <div className="card">
        <header className="card__head">
          <h2>Compose Email: PR {pr.prNumber} - {stageLabels[stage]}</h2>
        </header>

        {error && <p className="error-text" role="alert">{error}</p>}

        <form onSubmit={handleSubmit}>
          <Field htmlFor="mail-to" label="To" error={fields.toEmail} className="field--grow">
            <input
              id="mail-to"
              type="email"
              required
              disabled={isReadOnly}
              value={toEmail}
              onChange={(e) => setToEmail(e.target.value)}
              placeholder="recipient@company.com"
            />
          </Field>

          <Field htmlFor="mail-cc" label="CC" className="field--grow">
            <input
              id="mail-cc"
              type="email"
              disabled={isReadOnly}
              value={ccEmail}
              onChange={(e) => setCcEmail(e.target.value)}
              placeholder="cc@company.com (optional)"
            />
          </Field>

          <Field htmlFor="mail-subject" label="Subject" error={fields.subject} className="field--grow">
            <input
              id="mail-subject"
              required
              disabled={isReadOnly}
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              placeholder="Email subject"
            />
          </Field>

          <Field htmlFor="mail-message" label="Message" className="field--grow">
            <textarea
              id="mail-message"
              disabled={isReadOnly}
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              rows={8}
              placeholder="Email message (HTML supported)"
            />
          </Field>

          {approveUrl && rejectUrl && (
            <div className="notice notice--info">
              <p><strong>Approval Links (included in email):</strong></p>
              <ul>
                <li><a href={approveUrl} target="_blank" rel="noopener noreferrer">Approve Link</a></li>
                <li><a href={rejectUrl} target="_blank" rel="noopener noreferrer">Reject Link</a></li>
              </ul>
            </div>
          )}

          {rejectionReason && (
            <div className="notice notice--warning">
              <p><strong>Rejection Reason:</strong> {rejectionReason}</p>
            </div>
          )}

          <div className="card__foot">
            <div className="row">
              <button type="button" className="btn" onClick={onCancel} disabled={busy}>
                Cancel
              </button>
              <button type="submit" className="btn btn--primary" disabled={busy}>
                {busy ? 'Sending...' : 'Send Email'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}