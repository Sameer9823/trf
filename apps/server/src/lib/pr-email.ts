import { Pool, PoolClient, QueryResult } from 'pg';
import { config } from '../config.js';
import { buildLogger } from './logger.js';
import { writeAudit } from './audit.js';
import { sendEmail } from './email.js';
import { ddMMyyyy } from './dates.js';
import PDFDocument from 'pdfkit';

let loggerInstance: ReturnType<typeof buildLogger> | null = null;
function getLogger() {
  if (!loggerInstance) loggerInstance = buildLogger();
  return loggerInstance;
}

/** Common interface for Pool and PoolClient that we need. */
export interface QueryRunner {
  query<R extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<R>>;
}

export interface PREmailContext {
  prId: number;
  prNumber: string;
  prDate: string;
  remarks: string | null;
  items: Array<{ srNo: number; itemDescription: string; vendor: string | null; supplier: string | null; qty: number; uom: string }>;
  signoffs: Array<{ role: string; name: string | null; designation: string | null; signature: string | null; signedAt: string | null }>;
  createdByName: string;
  createdByEmail: string;
}

export interface GMApprovalContext extends PREmailContext {
  gmName: string;
  gmEmail: string;
  directorName: string;
  directorEmail: string;
  approveUrl: string;
  rejectUrl: string;
}

export interface FinalDecisionContext extends PREmailContext {
  requesterName: string;
  requesterEmail: string;
  finalStatus: 'Approved' | 'Rejected';
  rejectionReason?: string;
}

/** Generate PR PDF on the server using pdfkit (same layout as desktop print view). */
export async function generatePRPDF(ctx: PREmailContext): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    const doc = new PDFDocument({ margin: 50, size: 'A4' });

    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    // Header
    doc.fontSize(18).font('Helvetica-Bold').text('KAWMAN EXACT INGREDIENTS PRIVATE LIMITED', { align: 'center' });
    doc.fontSize(10).font('Helvetica').text('41, Raghunayakulu Street, Park town, Chennai - 600003', { align: 'center' });
    doc.text('Ph: 7010480958 | Email: info@kawmanexact.com', { align: 'center' });
    doc.text('GSTIN: 33AAICK8938N1ZT', { align: 'center' });
    doc.moveDown();

    // Title
    doc.fontSize(16).font('Helvetica-Bold').text('PURCHASE REQUEST', { align: 'center' });
    doc.fontSize(12).font('Helvetica');
    doc.text(`PR Number: ${ctx.prNumber}`);
    doc.text(`Date: ${ctx.prDate}`);
    doc.text(`Status: Draft`);
    doc.moveDown();

    // Remarks
    if (ctx.remarks) {
      doc.fontSize(10).font('Helvetica-Bold').text('Remarks:');
      doc.fontSize(10).font('Helvetica').text(ctx.remarks);
      doc.moveDown();
    }

    // Items table
    doc.fontSize(12).font('Helvetica-Bold').text('Items');
    const tableTop = doc.y;
    const colX = [50, 200, 350, 420, 480, 540];
    const headers = ['Sr. No.', 'Item Description', 'Vendor', 'Supplier', 'QTY', 'UOM'];

    doc.fontSize(9).font('Helvetica-Bold');
    headers.forEach((h, i) => { doc.text(h, colX[i], tableTop, { width: 80, align: i === 4 ? 'right' : 'left' }); });
    doc.moveTo(50, tableTop + 15).lineTo(590, tableTop + 15).stroke();

    let y = tableTop + 25;
    ctx.items.forEach((item, idx) => {
      doc.fontSize(9).font('Helvetica');
      doc.text(String(item.srNo), colX[0], y, { width: 40, align: 'center' });
      doc.text(item.itemDescription, colX[1], y, { width: 140 });
      doc.text(item.vendor ?? '—', colX[2], y, { width: 60 });
      doc.text(item.supplier ?? '—', colX[3], y, { width: 50 });
      doc.text(item.qty.toLocaleString(), colX[4], y, { width: 50, align: 'right' });
      doc.text(item.uom, colX[5], y, { width: 50, align: 'center' });
      y += 20;
    });

    doc.moveDown(2);

    // Sign-offs
    if (ctx.signoffs.length > 0) {
      doc.fontSize(12).font('Helvetica-Bold').text('Sign-off');
      const sigTop = doc.y;
      const sigHeaders = ['Role', 'Name', 'Designation', 'Signature', 'Date'];
      const sigX = [50, 150, 280, 400, 520];

      doc.fontSize(9).font('Helvetica-Bold');
      sigHeaders.forEach((h, i) => { doc.text(h, sigX[i], sigTop, { width: 100 }); });
      doc.moveTo(50, sigTop + 15).lineTo(590, sigTop + 15).stroke();

      let sy = sigTop + 25;
      ctx.signoffs.forEach((s) => {
        doc.fontSize(9).font('Helvetica');
        doc.text(s.role, sigX[0], sy, { width: 80 });
        doc.text(s.name ?? '—', sigX[1], sy, { width: 120 });
        doc.text(s.designation ?? '—', sigX[2], sy, { width: 110 });
        doc.text(s.signature ?? '—', sigX[3], sy, { width: 110 });
        doc.text(s.signedAt ?? '—', sigX[4], sy, { width: 100 });
        sy += 50;
      });
    }

    doc.end();
  });
}

/** Generate PR HTML for email body (same as print view). */
export function generatePRHTML(ctx: PREmailContext): string {
  const itemsHtml = ctx.items.map(item => `
    <tr>
      <td style="border: 1px solid #ddd; padding: 8px; text-align: center;">${item.srNo}</td>
      <td style="border: 1px solid #ddd; padding: 8px;">${escapeHtml(item.itemDescription)}</td>
      <td style="border: 1px solid #ddd; padding: 8px;">${escapeHtml(item.vendor ?? '—')}</td>
      <td style="border: 1px solid #ddd; padding: 8px;">${escapeHtml(item.supplier ?? '—')}</td>
      <td style="border: 1px solid #ddd; padding: 8px; text-align: right;">${item.qty.toLocaleString()}</td>
      <td style="border: 1px solid #ddd; padding: 8px; text-align: center;">${escapeHtml(item.uom)}</td>
    </tr>
  `).join('');

  const signoffsHtml = ctx.signoffs.map(s => `
    <tr>
      <td style="border: 1px solid #ddd; padding: 8px; font-weight: bold;">${escapeHtml(s.role)}</td>
      <td style="border: 1px solid #ddd; padding: 8px;">${escapeHtml(s.name ?? '')}</td>
      <td style="border: 1px solid #ddd; padding: 8px;">${escapeHtml(s.designation ?? '')}</td>
      <td style="border: 1px solid #ddd; padding: 8px; min-height: 40px;">${escapeHtml(s.signature ?? '')}</td>
    </tr>
  `).join('');

  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { font-family: Arial, sans-serif; font-size: 12px; color: #333; }
    .header-box { border: 2px solid #000; padding: 16px; margin-bottom: 16px; }
    .company-name { font-size: 18px; font-weight: bold; text-align: center; margin-bottom: 8px; }
    .company-details { font-size: 11px; text-align: center; line-height: 1.6; }
    .title-box { border: 2px solid #000; padding: 16px; margin-bottom: 16px; text-align: center; }
    .title { font-size: 20px; font-weight: bold; margin-bottom: 8px; }
    .title-meta { display: flex; justify-content: space-between; font-size: 12px; }
    table { width: 100%; border-collapse: collapse; margin-bottom: 16px; }
    th { background: #f0f0f0; border: 1px solid #ddd; padding: 8px; font-weight: bold; }
    .remarks-box { border: 1px solid #ddd; padding: 12px; margin-bottom: 16px; min-height: 60px; }
    .signoff-table th { background: #f0f0f0; }
    .footer { margin-top: 24px; font-size: 11px; color: #666; text-align: center; }
  </style>
</head>
<body>
  <div class="header-box">
    <div class="company-name">KAWMAN EXACT INGREDIENTS PRIVATE LIMITED</div>
    <div class="company-details">
      41, Raghunayakulu Street, Park town, Chennai - 600003<br>
      Ph: 7010480958 | Email: info@kawmanexact.com<br>
      GSTIN: 33AAICK8938N1ZT
    </div>
  </div>

  <div class="title-box">
    <div class="title">PURCHASE REQUEST</div>
    <div class="title-meta">
      <div><strong>PR Number:</strong> ${escapeHtml(ctx.prNumber)}</div>
      <div><strong>Date:</strong> ${ddMMyyyy(ctx.prDate)}</div>
    </div>
  </div>

  <table>
    <thead>
      <tr>
        <th style="width: 5%;">Sr. No.</th>
        <th style="width: 40%;">Item Description</th>
        <th style="width: 15%;">Vendor</th>
        <th style="width: 15%;">Supplier</th>
        <th style="width: 10%;">QTY</th>
        <th style="width: 10%;">UOM</th>
      </tr>
    </thead>
    <tbody>
      ${itemsHtml}
    </tbody>
  </table>

  <div class="remarks-box">
    <strong>Remarks:</strong> ${escapeHtml(ctx.remarks ?? '—')}
  </div>

  <table class="signoff-table">
    <thead>
      <tr>
        <th style="width: 20%;">Role</th>
        <th style="width: 25%;">Name</th>
        <th style="width: 25%;">Designation</th>
        <th style="width: 30%;">Signature</th>
      </tr>
    </thead>
    <tbody>
      ${signoffsHtml}
    </tbody>
  </table>

  <div class="footer">
    Generated on ${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} by ${escapeHtml(ctx.createdByName)} (${escapeHtml(ctx.createdByEmail)})
  </div>
</body>
</html>
  `;
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

/** Send PR submission email from requester to GM. */
export async function sendPRSubmissionEmail(
  client: QueryRunner,
  actorEmployeeId: number,
  ctx: PREmailContext,
  gmEmail: string,
  ccEmail: string | undefined,
  customSubject: string | undefined,
  customMessage: string | undefined
): Promise<{ success: boolean; error?: string; emailId?: number }> {
  try {
    const subject = customSubject ?? `Purchase Request ${ctx.prNumber} Submitted for Approval`;
    const htmlMessage = customMessage 
      ? `<p>${escapeHtml(customMessage).replace(/\n/g, '<br>')}</p>`
      : `<p>Dear GM,</p><p>Purchase Request <strong>${escapeHtml(ctx.prNumber)}</strong> dated ${ddMMyyyy(ctx.prDate)} has been submitted for your approval.</p><p>Please review the attached PR and take action.</p>`;

    const pdfBuffer = await generatePRPDF(ctx);
    const pdfBase64 = pdfBuffer.toString('base64');
    const htmlWithAttachment = htmlMessage + `<br><br><hr><p><em>PDF attachment: PR-${ctx.prNumber.replace(/[\\/:*?"<>|]/g, '-')}.pdf</em></p>`;

    const result = await sendEmail({
      to: gmEmail,
      cc: ccEmail,
      subject,
      html: htmlWithAttachment,
      text: customMessage ?? `Purchase Request ${ctx.prNumber} submitted for approval.`,
      attachments: [{
        filename: `PR-${ctx.prNumber.replace(/[\\/:*?"<>|]/g, '-')}.pdf`,
        content: pdfBase64,
        contentType: 'application/pdf',
      }],
    }, 'pr_submit');

    if (!result) throw new Error('SMTP send failed');

    // Record email in database
    const emailResult = await client.query(
      `INSERT INTO pr_emails (pr_id, stage, from_employee_id, to_email, cc_email, subject, message, html_message, pdf_attached, status, sent_at)
       VALUES ($1, 'submit', $2, $3, $4, $5, $6, $7, TRUE, 'sent', now())
       RETURNING id`,
      [ctx.prId, actorEmployeeId, gmEmail, ccEmail ?? null, subject, customMessage ?? null, htmlMessage],
    ) as { rows: Array<{ id: number }> };

    await writeAudit(client, {
      userId: actorEmployeeId,
      action: 'pr.mail_sent',
      module: 'pr',
      recordType: 'PR',
      recordRef: ctx.prNumber,
      newValue: { stage: 'submit', to: gmEmail, cc: ccEmail },
    });

    await client.query(
      `UPDATE purchase_requests SET email_status = 'sent', last_email_error = NULL WHERE id = $1`,
      [ctx.prId],
    );

    return { success: true, emailId: emailResult.rows[0].id };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : 'Unknown error';
    getLogger().error({ err, prId: ctx.prId }, 'Failed to send PR submission email');
    
    // Record failure
    await client.query(
      `INSERT INTO pr_emails (pr_id, stage, from_employee_id, to_email, cc_email, subject, message, html_message, pdf_attached, status, error_message, attempts, last_attempt_at)
       VALUES ($1, 'submit', $2, $3, $4, $5, $6, $7, TRUE, 'failed', $8, 1, now())`,
      [ctx.prId, actorEmployeeId, gmEmail, ccEmail ?? null, customSubject ?? `PR ${ctx.prNumber} Submitted`, customMessage ?? null, errorMessage],
    );

    await client.query(
      `UPDATE purchase_requests SET email_status = 'failed', last_email_error = $2 WHERE id = $1`,
      [ctx.prId, errorMessage],
    );

    return { success: false, error: errorMessage };
  }
}

/** Send GM approval email from GM to Director. */
export async function sendGMApprovalEmail(
  client: QueryRunner,
  actorEmployeeId: number,
  ctx: GMApprovalContext,
  directorEmail: string,
  ccEmail: string | undefined,
  customSubject: string | undefined,
  customMessage: string | undefined
): Promise<{ success: boolean; error?: string; emailId?: number }> {
  try {
    const subject = customSubject ?? `Purchase Request ${ctx.prNumber} - GM Approved, Awaiting Director Approval`;
    const htmlMessage = customMessage
      ? `<p>${escapeHtml(customMessage).replace(/\n/g, '<br>')}</p>`
      : `<p>Dear Director,</p><p>Purchase Request <strong>${escapeHtml(ctx.prNumber)}</strong> has been approved by GM <strong>${escapeHtml(ctx.gmName)}</strong>.</p><p>Please review and approve/reject:</p><ul><li><a href="${ctx.approveUrl}">Approve</a></li><li><a href="${ctx.rejectUrl}">Reject</a></li></ul>`;

    const pdfBuffer = await generatePRPDF(ctx);
    const htmlWithAttachment = htmlMessage + `<br><br><hr><p><em>PDF attachment included</em></p>`;

    const result = await sendEmail({
      to: directorEmail,
      cc: ccEmail,
      subject,
      html: htmlWithAttachment,
      text: customMessage ?? `PR ${ctx.prNumber} approved by GM. Awaiting Director approval.`,
      attachments: [{
        filename: `PR-${ctx.prNumber.replace(/[\\/:*?"<>|]/g, '-')}.pdf`,
        content: pdfBuffer.toString('base64'),
        contentType: 'application/pdf',
      }],
    }, 'pr_gm_approve');

    if (!result) throw new Error('SMTP send failed');

    const emailResult = await client.query(
      `INSERT INTO pr_emails (pr_id, stage, from_employee_id, to_email, cc_email, subject, message, html_message, pdf_attached, status, sent_at)
       VALUES ($1, 'gm_approve', $2, $3, $4, $5, $6, $7, TRUE, 'sent', now())
       RETURNING id`,
      [ctx.prId, actorEmployeeId, directorEmail, ccEmail ?? null, subject, customMessage ?? null, htmlMessage],
    ) as { rows: Array<{ id: number }> };

    await writeAudit(client, {
      userId: actorEmployeeId,
      action: 'pr.mail_sent',
      module: 'pr',
      recordType: 'PR',
      recordRef: ctx.prNumber,
      newValue: { stage: 'gm_approve', to: directorEmail, cc: ccEmail },
    });

    await client.query(
      `UPDATE purchase_requests SET email_status = 'sent', last_email_error = NULL WHERE id = $1`,
      [ctx.prId],
    );

    return { success: true, emailId: emailResult.rows[0].id };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : 'Unknown error';
    getLogger().error({ err, prId: ctx.prId }, 'Failed to send GM approval email');
    
    await client.query(
      `INSERT INTO pr_emails (pr_id, stage, from_employee_id, to_email, cc_email, subject, message, html_message, pdf_attached, status, error_message, attempts, last_attempt_at)
       VALUES ($1, 'gm_approve', $2, $3, $4, $5, $6, $7, TRUE, 'failed', $8, 1, now())`,
      [ctx.prId, actorEmployeeId, directorEmail, ccEmail ?? null, customSubject ?? `PR ${ctx.prNumber} GM Approved`, customMessage ?? null, errorMessage],
    );

    await client.query(
      `UPDATE purchase_requests SET email_status = 'failed', last_email_error = $2 WHERE id = $1`,
      [ctx.prId, errorMessage],
    );

    return { success: false, error: errorMessage };
  }
}

/** Send final decision email to requester. */
export async function sendFinalDecisionEmail(
  client: QueryRunner,
  actorEmployeeId: number,
  ctx: FinalDecisionContext,
  customSubject: string | undefined,
  customMessage: string | undefined
): Promise<{ success: boolean; error?: string; emailId?: number }> {
  try {
    const isApproved = ctx.finalStatus === 'Approved';
    const subject = customSubject ?? `Purchase Request ${ctx.prNumber} ${isApproved ? 'Approved' : 'Rejected'}`;
    const htmlMessage = customMessage
      ? `<p>${escapeHtml(customMessage).replace(/\n/g, '<br>')}</p>`
      : `<p>Dear ${escapeHtml(ctx.requesterName)},</p><p>Your Purchase Request <strong>${escapeHtml(ctx.prNumber)}</strong> has been <strong>${isApproved ? 'approved' : 'rejected'}</strong>.${ctx.rejectionReason ? `<br>Reason: ${escapeHtml(ctx.rejectionReason)}` : ''}</p>`;

    const pdfBuffer = await generatePRPDF(ctx);
    const htmlWithAttachment = htmlMessage + `<br><br><hr><p><em>PDF attachment included</em></p>`;

    const result = await sendEmail({
      to: ctx.requesterEmail,
      subject,
      html: htmlWithAttachment,
      text: customMessage ?? `PR ${ctx.prNumber} ${isApproved ? 'approved' : 'rejected'}.`,
      attachments: [{
        filename: `PR-${ctx.prNumber.replace(/[\\/:*?"<>|]/g, '-')}.pdf`,
        content: pdfBuffer.toString('base64'),
        contentType: 'application/pdf',
      }],
    }, isApproved ? 'pr_final_approve' : 'pr_reject');

    if (!result) throw new Error('SMTP send failed');

    const emailResult = await client.query(
      `INSERT INTO pr_emails (pr_id, stage, from_employee_id, to_email, subject, message, html_message, pdf_attached, status, sent_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, 'sent', now())
       RETURNING id`,
      [ctx.prId, isApproved ? 'final_approve' : 'reject', actorEmployeeId, ctx.requesterEmail, subject, customMessage ?? null, htmlMessage],
    ) as { rows: Array<{ id: number }> };

    await writeAudit(client, {
      userId: actorEmployeeId,
      action: 'pr.mail_sent',
      module: 'pr',
      recordType: 'PR',
      recordRef: ctx.prNumber,
      newValue: { stage: isApproved ? 'final_approve' : 'reject', to: ctx.requesterEmail },
    });

    await client.query(
      `UPDATE purchase_requests SET email_status = 'sent', last_email_error = NULL WHERE id = $1`,
      [ctx.prId],
    );

    return { success: true, emailId: emailResult.rows[0].id };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : 'Unknown error';
    getLogger().error({ err, prId: ctx.prId }, 'Failed to send final decision email');
    
    await client.query(
      `INSERT INTO pr_emails (pr_id, stage, from_employee_id, to_email, subject, message, html_message, pdf_attached, status, error_message, attempts, last_attempt_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, 'failed', $8, 1, now())`,
      [ctx.prId, ctx.finalStatus === 'Approved' ? 'final_approve' : 'reject', actorEmployeeId, ctx.requesterEmail, customSubject ?? `PR ${ctx.prNumber} ${ctx.finalStatus}`, customMessage ?? null, errorMessage],
    );

    await client.query(
      `UPDATE purchase_requests SET email_status = 'failed', last_email_error = $2 WHERE id = $1`,
      [ctx.prId, errorMessage],
    );

    return { success: false, error: errorMessage };
  }
}

interface PREmailRow {
  id: number;
  pr_id: number;
  stage: string;
  from_employee_id: number;
  to_email: string;
  cc_email: string | null;
  subject: string;
  message: string | null;
  html_message: string | null;
  pdf_attached: boolean;
  zoho_message_id: string | null;
  status: string;
  error_message: string | null;
  attempts: number;
  last_attempt_at: Date | null;
  sent_at: Date | null;
  created_at: Date;
  updated_at: Date;
  [key: string]: unknown;
}

interface PRDetailRow {
  id: number;
  pr_number: string;
  pr_date: string;
  remarks: string | null;
  created_by_name: string;
  created_by_email: string;
  gm_email: string | null;
  director_email: string | null;
  rejection_reason: string | null;
  created_by: number;
  [key: string]: unknown;
}

interface PRItemRow {
  srNo: number;
  itemDescription: string;
  vendor: string | null;
  supplier: string | null;
  qty: number;
  uom: string;
  [key: string]: unknown;
}

interface PRSignoffRow {
  role: string;
  name: string | null;
  designation: string | null;
  signature: string | null;
  signedAt: string | null;
  [key: string]: unknown;
}

/** Resend a failed email. */
export async function resendPREmail(
  client: QueryRunner,
  actorEmployeeId: number,
  emailId: number
): Promise<{ success: boolean; error?: string }> {
  const emailRes = await client.query<PREmailRow>(
    `SELECT * FROM pr_emails WHERE id = $1`,
    [emailId],
  );
  const email = emailRes.rows[0];
  if (!email) return { success: false, error: 'Email record not found' };

  // Get PR details
  const prRes = await client.query<PRDetailRow>(
    `SELECT pr.*, e.full_name AS created_by_name, e.email AS created_by_email
     FROM purchase_requests pr
     JOIN employees e ON e.id = pr.created_by
     WHERE pr.id = $1`,
    [email.pr_id],
  );
  const pr = prRes.rows[0];
  if (!pr) return { success: false, error: 'PR not found' };

  // Get items and signoffs
  const itemsRes = await client.query<PRItemRow>(
    `SELECT * FROM purchase_request_items WHERE pr_id = $1 ORDER BY sr_no`,
    [pr.id],
  );
  const signoffsRes = await client.query<PRSignoffRow>(
    `SELECT * FROM purchase_request_signoffs WHERE pr_id = $1`,
    [pr.id],
  );

  const ctx: PREmailContext = {
    prId: pr.id,
    prNumber: pr.pr_number,
    prDate: pr.pr_date,
    remarks: pr.remarks,
    items: itemsRes.rows,
    signoffs: signoffsRes.rows,
    createdByName: pr.created_by_name,
    createdByEmail: pr.created_by_email,
  };

  // Increment attempts
  await client.query(
    `UPDATE pr_emails SET attempts = attempts + 1, last_attempt_at = now(), status = 'resending' WHERE id = $1`,
    [emailId],
  );

  // Dispatch based on stage
  switch (email.stage) {
    case 'submit': {
      const gmEmail = pr.gm_email ?? ''; // Would need to be stored or looked up
      return sendPRSubmissionEmail(client, actorEmployeeId, ctx, gmEmail, email.cc_email ?? undefined, email.subject, email.message ?? undefined);
    }
    case 'gm_approve': {
      const directorEmail = pr.director_email ?? '';
      return sendGMApprovalEmail(client, actorEmployeeId, {
        ...ctx,
        gmName: '', gmEmail: '',
        directorName: '', directorEmail,
        approveUrl: '', rejectUrl: '',
      }, directorEmail, email.cc_email ?? undefined, email.subject, email.message ?? undefined);
    }
    case 'final_approve':
    case 'reject': {
      const requesterEmail = pr.created_by_email;
      return sendFinalDecisionEmail(client, actorEmployeeId, {
        ...ctx,
        requesterName: pr.created_by_name,
        requesterEmail,
        finalStatus: email.stage === 'final_approve' ? 'Approved' : 'Rejected',
        rejectionReason: pr.rejection_reason ?? undefined,
      }, email.subject, email.message ?? undefined);
    }
    default:
      return { success: false, error: `Unknown email stage: ${email.stage}` };
  }
}