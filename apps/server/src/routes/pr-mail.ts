import { Router } from 'express';
import { z } from 'zod';
import { PoolClient } from 'pg';
import crypto from 'node:crypto';
import type { EmployeeProfile } from '@trf/shared';
import { config } from '../config.js';
import { pool, withTransaction } from '../db.js';
import { AppError, badRequest, forbidden, notFound, unauthorized } from '../lib/errors.js';
import { writeAudit } from '../lib/audit.js';
import { hashToken, randomToken } from '../lib/password.js';
import { buildAuthUrl, exchangeCodeForTokens, getValidAccessToken, revokeTokens } from '../lib/zoho-oauth.js';
import { sendPRSubmissionEmail, sendGMApprovalEmail, sendFinalDecisionEmail, resendPREmail } from '../lib/pr-email.js';
import { authenticate, currentEmployee, requirePermission, validateBody } from '../middleware/auth.js';

const prMailRouter = Router();
prMailRouter.use(authenticate);

const ISO_DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the date format yyyy-mm-dd.');

/** GET /api/pr-mail/zoho/auth-url - Get Zoho OAuth authorization URL */
prMailRouter.get('/zoho/auth-url', requirePermission('pr.create'), async (req, res, next) => {
  try {
    const user = currentEmployee(req);
    const state = `${user.id}:${randomToken(16)}`; // employeeId:random
    const authUrl = buildAuthUrl(state);
    res.json({ authUrl, state });
  } catch (err) {
    next(err);
  }
});

/** GET /api/pr-mail/zoho/callback - OAuth callback from Zoho */
prMailRouter.get('/zoho/callback', async (req, res, next) => {
  try {
    const { code, state, error, error_description } = req.query as Record<string, string>;
    
    if (error) {
      return res.redirect(`${config.FRONTEND_URL ?? 'http://localhost:5173'}/#/prs?zoho_error=${encodeURIComponent(error_description ?? error)}`);
    }

    if (!code || !state) {
      throw badRequest('Missing code or state parameter');
    }

    // Parse state: employeeId:random
    const [employeeIdStr] = state.split(':');
    const employeeId = parseInt(employeeIdStr, 10);
    if (!Number.isInteger(employeeId) || employeeId <= 0) {
      throw badRequest('Invalid state parameter');
    }

    // Verify the employee exists and is active
    const empRes = await pool.query<{ id: number; email: string; full_name: string; is_active: boolean }>(
      `SELECT id, email, full_name, is_active FROM employees WHERE id = $1`,
      [employeeId],
    );
    const employee = empRes.rows[0];
    if (!employee || !employee.is_active) {
      throw notFound('Employee not found or inactive');
    }

    // Exchange code for tokens
    const tokens = await exchangeCodeForTokens(code);

    // Verify the email matches
    if (tokens.email.toLowerCase() !== employee.email.toLowerCase()) {
      return res.redirect(`${config.FRONTEND_URL ?? 'http://localhost:5173'}/#/prs?zoho_error=${encodeURIComponent('The Zoho account email does not match your TRF email. Please use the correct Zoho account.')}`);
    }

    // Encrypt and store tokens
    const accessTokenEnc = (await import('../lib/zoho-oauth.js')).encryptToken(tokens.accessToken);
    const refreshTokenEnc = (await import('../lib/zoho-oauth.js')).encryptToken(tokens.refreshToken);

    await withTransaction(async (client) => {
      await client.query(
        `INSERT INTO zoho_mailboxes (employee_id, zoho_account_id, email, access_token_enc, refresh_token_enc, token_expires_at, scopes)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (employee_id) DO UPDATE SET
           zoho_account_id = EXCLUDED.zoho_account_id,
           email = EXCLUDED.email,
           access_token_enc = EXCLUDED.access_token_enc,
           refresh_token_enc = EXCLUDED.refresh_token_enc,
           token_expires_at = EXCLUDED.token_expires_at,
           scopes = EXCLUDED.scopes,
           is_active = TRUE,
           revoked_at = NULL,
           revoked_reason = NULL,
           updated_at = now()`,
        [employeeId, tokens.accountId, tokens.email, accessTokenEnc, refreshTokenEnc, tokens.expiresAt, tokens.scopes],
      );

      await writeAudit(client, {
        userId: employeeId,
        userName: employee.full_name,
        action: 'zoho.connected',
        module: 'pr',
        recordType: 'ZohoMailbox',
        recordRef: employee.email,
        newValue: { accountId: tokens.accountId, scopes: tokens.scopes },
      });
    });

    res.redirect(`${config.FRONTEND_URL ?? 'http://localhost:5173'}/#/prs?zoho_connected=true`);
  } catch (err) {
    next(err);
  }
});

/** GET /api/pr-mail/zoho/status - Check if current user has Zoho connected */
prMailRouter.get('/zoho/status', requirePermission('pr.view'), async (req, res, next) => {
  try {
    const user = currentEmployee(req);
    const result = await pool.query<{ is_active: boolean; email: string; connected_at: Date; revoked_at: Date | null; revoked_reason: string | null }>(
      `SELECT is_active, email, connected_at, revoked_at, revoked_reason FROM zoho_mailboxes WHERE employee_id = $1`,
      [user.id],
    );
    const row = result.rows[0];
    if (!row) {
      return res.json({ connected: false });
    }
    res.json({
      connected: row.is_active && !row.revoked_at,
      email: row.email,
      connectedAt: row.connected_at,
      revokedAt: row.revoked_at,
      revokedReason: row.revoked_reason,
      needsReconnect: row.is_active && !!row.revoked_at,
    });
  } catch (err) {
    next(err);
  }
});

/** POST /api/pr-mail/zoho/disconnect - Disconnect Zoho mailbox */
prMailRouter.post('/zoho/disconnect', requirePermission('pr.create'), async (req, res, next) => {
  try {
    const user = currentEmployee(req);
    
    await withTransaction(async (client) => {
      const result = await client.query<{ access_token_enc: string }>(
        `SELECT access_token_enc FROM zoho_mailboxes WHERE employee_id = $1 AND is_active = TRUE`,
        [user.id],
      );
      const row = result.rows[0];
      
      if (row) {
        try {
          const accessToken = (await import('../lib/zoho-oauth.js')).decryptToken(row.access_token_enc);
          await revokeTokens(accessToken);
        } catch {
          // Ignore revocation errors
        }
      }

      await client.query(
        `UPDATE zoho_mailboxes SET is_active = FALSE, revoked_at = now(), revoked_reason = 'User disconnected' WHERE employee_id = $1`,
        [user.id],
      );

      await writeAudit(client, {
        userId: user.id,
        userName: user.fullName,
        action: 'zoho.disconnected',
        module: 'pr',
        recordType: 'ZohoMailbox',
        recordRef: user.email,
      });
    });

    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/** POST /api/pr-mail/send - Send PR email (submit, approve, reject) */
const sendMailSchema = z.object({
  prId: z.number().int().positive(),
  stage: z.enum(['submit', 'gm_approve', 'director_approve', 'final_approve', 'reject']),
  toEmail: z.string().email(),
  ccEmail: z.string().email().optional().nullable(),
  subject: z.string().trim().max(500).optional(),
  message: z.string().trim().max(10000).optional().nullable(),
  // For gm_approve/director_approve
  approveUrl: z.string().url().optional(),
  rejectUrl: z.string().url().optional(),
  // For final decision
  finalStatus: z.enum(['Approved', 'Rejected']).optional(),
  rejectionReason: z.string().trim().max(2000).optional().nullable(),
});

prMailRouter.post('/send', requirePermission('pr.edit'), validateBody(sendMailSchema), async (req, res, next) => {
  try {
    const user = currentEmployee(req);
    const body = req.body as z.infer<typeof sendMailSchema>;

    // Get PR with items and signoffs
    const prRes = await pool.query(
      `SELECT pr.*, e.full_name AS created_by_name, e.email AS created_by_email
       FROM purchase_requests pr
       JOIN employees e ON e.id = pr.created_by
       WHERE pr.id = $1`,
      [body.prId],
    );
    const pr = prRes.rows[0];
    if (!pr) throw notFound();

    const itemsRes = await pool.query(
      `SELECT * FROM purchase_request_items WHERE pr_id = $1 ORDER BY sr_no`,
      [body.prId],
    );
    const signoffsRes = await pool.query(
      `SELECT * FROM purchase_request_signoffs WHERE pr_id = $1`,
      [body.prId],
    );

    const ctx = {
      prId: pr.id,
      prNumber: pr.pr_number,
      prDate: pr.pr_date,
      remarks: pr.remarks,
      items: itemsRes.rows,
      signoffs: signoffsRes.rows,
      createdByName: pr.created_by_name,
      createdByEmail: pr.created_by_email,
    };

    let result: { success: boolean; error?: string; emailId?: number };

    switch (body.stage) {
      case 'submit': {
        // Only the creator (or Admin) can submit
        if (pr.created_by !== user.id && user.role !== 'Admin') {
          throw forbidden('Only the requester can submit this PR');
        }
        if (pr.status !== 'Draft') {
          throw badRequest('Only Draft PRs can be submitted');
        }
        result = await sendPRSubmissionEmail(
          pool,
          user.id,
          ctx,
          body.toEmail,
          body.ccEmail ?? undefined,
          body.subject,
          body.message ?? undefined
        );
        if (result.success) {
          await pool.query(
            `UPDATE purchase_requests SET status = 'Submitted', email_status = 'sent' WHERE id = $1`,
            [body.prId],
          );
        }
        break;
      }
      case 'gm_approve': {
        // Only GM can approve at this stage
        if (!['Admin', 'GM'].includes(user.role)) {
          throw forbidden('Only GM or Admin can approve at this stage');
        }
        if (!body.approveUrl || !body.rejectUrl) {
          throw badRequest('Approve and reject URLs are required for GM approval');
        }
        // Get GM and Director details
        const gmRes = await pool.query(`SELECT full_name, email FROM employees WHERE id = $1`, [user.id]);
        const gm = gmRes.rows[0];
        const dirRes = await pool.query(`SELECT full_name, email FROM employees WHERE id = $1`, [body.toEmail]); // toEmail is director
        const dir = dirRes.rows[0];
        if (!dir) throw badRequest('Director not found');

        result = await sendGMApprovalEmail(pool, user.id, {
          ...ctx,
          gmName: gm.full_name,
          gmEmail: gm.email,
          directorName: dir.full_name,
          directorEmail: dir.email,
          approveUrl: body.approveUrl,
          rejectUrl: body.rejectUrl,
        }, dir.email, body.ccEmail ?? undefined, body.subject, body.message ?? undefined);
        if (result.success) {
          await pool.query(
            `UPDATE purchase_requests SET status = 'Submitted', email_status = 'sent', gm_approver_id = $2, gm_approved_at = now() WHERE id = $1`,
            [body.prId, user.id],
          );
        }
        break;
      }
      case 'director_approve': {
        // Director approves
        if (!['Admin', 'GM', 'Manager'].includes(user.role)) {
          throw forbidden('Only Director/GM/Admin can approve at this stage');
        }
        if (!body.approveUrl || !body.rejectUrl) {
          throw badRequest('Approve and reject URLs are required for Director approval');
        }
        // Similar to gm_approve but for director
        result = await sendGMApprovalEmail(pool, user.id, {
          ...ctx,
          gmName: '', gmEmail: '',
          directorName: user.fullName,
          directorEmail: user.email,
          approveUrl: body.approveUrl,
          rejectUrl: body.rejectUrl,
        }, body.toEmail, body.ccEmail ?? undefined, body.subject, body.message ?? undefined);
        if (result.success) {
          await pool.query(
            `UPDATE purchase_requests SET status = 'Submitted', email_status = 'sent', director_approver_id = $2, director_approved_at = now() WHERE id = $1`,
            [body.prId, user.id],
          );
        }
        break;
      }
      case 'final_approve':
      case 'reject': {
        // Final approval/rejection
        if (!['Admin', 'GM'].includes(user.role)) {
          throw forbidden('Only GM or Admin can give final approval/rejection');
        }
        const requesterRes = await pool.query(`SELECT full_name, email FROM employees WHERE id = $1`, [pr.created_by]);
        const requester = requesterRes.rows[0];
        if (!requester) throw notFound('Requester not found');

        result = await sendFinalDecisionEmail(pool, user.id, {
          ...ctx,
          requesterName: requester.full_name,
          requesterEmail: requester.email,
          finalStatus: body.finalStatus ?? (body.stage === 'final_approve' ? 'Approved' : 'Rejected'),
          rejectionReason: body.rejectionReason ?? undefined,
        }, body.subject, body.message ?? undefined);
        
        if (result.success) {
          const isApproved = body.stage === 'final_approve';
          await pool.query(
            `UPDATE purchase_requests 
             SET status = $2, email_status = 'sent', 
                 final_approver_id = $3, final_approved_at = $4,
                 rejected_at = $5, rejection_reason = $6
             WHERE id = $1`,
            [body.prId, isApproved ? 'Approved' : 'Rejected', user.id, isApproved ? new Date() : null, isApproved ? null : new Date(), body.rejectionReason ?? null],
          );
        }
        break;
      }
      default:
        throw badRequest(`Unknown stage: ${body.stage}`);
    }

    if (!result.success) {
      return res.status(500).json({ ok: false, error: result.error });
    }
    res.json({ ok: true, emailId: result.emailId });
  } catch (err) {
    next(err);
  }
});

/** POST /api/pr-mail/resend - Resend a failed email */
prMailRouter.post('/resend', requirePermission('pr.edit'), validateBody(z.object({ emailId: z.number().int().positive() })), async (req, res, next) => {
  try {
    const user = currentEmployee(req);
    const { emailId } = req.body as { emailId: number };
    const result = await resendPREmail(pool, user.id, emailId);
    if (!result.success) {
      return res.status(500).json({ ok: false, error: result.error });
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/** GET /api/pr-mail/history/:prId - Get email history for a PR */
prMailRouter.get('/history/:prId', requirePermission('pr.view'), async (req, res, next) => {
  try {
    const prId = Number(req.params.prId);
    if (!Number.isInteger(prId) || prId <= 0) throw notFound();

    const result = await pool.query(
      `SELECT pe.*, e.full_name AS sent_by_name
       FROM pr_emails pe
       LEFT JOIN employees e ON e.id = pe.from_employee_id
       WHERE pe.pr_id = $1
       ORDER BY pe.created_at DESC`,
      [prId],
    );
    res.json({ items: result.rows });
  } catch (err) {
    next(err);
  }
});

/** GET /api/pr-mail/approve/:token - Approve PR via email link (shows confirmation page) */
const approvePageSchema = z.object({
  token: z.string().min(1),
  password: z.string().min(1).optional(), // For POST confirmation
});

prMailRouter.get('/approve/:token', async (req, res, next) => {
  try {
    const { token } = req.params;
    const tokenHash = hashToken(token);
    
    const result = await pool.query(
      `SELECT pat.*, pr.pr_number, pr.status, e.full_name AS approver_name, e.email AS approver_email
       FROM pr_approval_tokens pat
       JOIN purchase_requests pr ON pr.id = pat.pr_id
       JOIN employees e ON e.id = pat.approver_employee_id
       WHERE pat.token_hash = $1 AND pat.used_at IS NULL AND pat.expires_at > now()`,
      [tokenHash],
    );
    
    const tokenRow = result.rows[0];
    if (!tokenRow) {
      return res.status(404).send(`
        <html><body style="font-family: Arial; padding: 40px; text-align: center;">
          <h1>Invalid or Expired Link</h1>
          <p>This approval link is invalid, has been used, or has expired.</p>
          <p>Please request a new approval email.</p>
        </body></html>
      `);
    }

    // Show confirmation page - GET does nothing, only shows the PR details
    const isApproved = tokenRow.action === 'approve';
    const actionLabel = isApproved ? 'Approve' : 'Reject';
    const stageLabel = tokenRow.stage.replace('_', ' ').toUpperCase();
    
    res.send(`
      <html>
      <head>
        <title>Confirm ${actionLabel} - PR ${tokenRow.pr_number}</title>
        <style>
          body { font-family: Arial, sans-serif; max-width: 600px; margin: 40px auto; padding: 20px; }
          .card { border: 1px solid #ddd; border-radius: 8px; padding: 24px; }
          h1 { color: ${isApproved ? '#166534' : '#991b1b'}; }
          .detail { margin: 12px 0; }
          .label { font-weight: bold; color: #666; }
          form { margin-top: 24px; }
          input[type=password] { width: 100%; padding: 10px; margin: 8px 0 16px; border: 1px solid #ccc; border-radius: 4px; }
          button { padding: 12px 24px; background: ${isApproved ? '#16a34a' : '#dc2626'}; color: white; border: none; border-radius: 4px; cursor: pointer; font-size: 16px; }
          button:hover { opacity: 0.9; }
          textarea { width: 100%; padding: 10px; margin: 8px 0 16px; border: 1px solid #ccc; border-radius: 4px; min-height: 80px; }
        </style>
      </head>
      <body>
        <div class="card">
          <h1>Confirm ${actionLabel} for PR ${tokenRow.pr_number}</h1>
          <p>You are about to <strong>${actionLabel.toLowerCase()}</strong> this Purchase Request as part of the <strong>${stageLabel}</strong> stage.</p>
          <p>Approver: ${tokenRow.approver_name} (${tokenRow.approver_email})</p>
          <div class="detail"><span class="label">Current Status:</span> ${tokenRow.status}</div>
          <p style="color: #666; font-size: 14px;">Opening this link does not change anything. You must enter your TRF password and confirm below.</p>
          
          <form method="POST" action="/api/pr-mail/approve/${encodeURIComponent(token)}">
            <input type="password" name="password" placeholder="Enter your TRF password" required autocomplete="current-password" />
            ${!isApproved ? '<textarea name="reason" placeholder="Rejection reason (required for reject)" required></textarea>' : ''}
            <button type="submit">Confirm ${actionLabel}</button>
          </form>
        </div>
      </body>
      </html>
    `);
  } catch (err) {
    next(err);
  }
});

/** POST /api/pr-mail/approve/:token - Confirm approval/rejection with password */
prMailRouter.post('/approve/:token', async (req, res, next) => {
  try {
    const { token } = req.params;
    const { password, reason } = req.body as { password?: string; reason?: string };
    const tokenHash = hashToken(token);
    
    const result = await pool.query(
      `SELECT pat.*, pr.*, e.full_name AS approver_name, e.email AS approver_email, e.password_hash
       FROM pr_approval_tokens pat
       JOIN purchase_requests pr ON pr.id = pat.pr_id
       JOIN employees e ON e.id = pat.approver_employee_id
       WHERE pat.token_hash = $1 AND pat.used_at IS NULL AND pat.expires_at > now()`,
      [tokenHash],
    );
    
    const tokenRow = result.rows[0];
    if (!tokenRow) {
      throw notFound('Invalid or expired approval token');
    }

    // Verify password
    const { verifyPassword } = await import('../lib/password.js');
    const passwordOk = await verifyPassword(tokenRow.password_hash, password ?? '');
    if (!passwordOk) {
      // Rate limiting: log failed attempt
      await writeAudit(pool, {
        userId: tokenRow.approver_employee_id,
        action: 'pr.approval_password_failed',
        module: 'pr',
        recordType: 'PR',
        recordRef: tokenRow.pr_number,
      });
      throw unauthorized('Incorrect password');
    }

    // Check if this action is valid for current PR status
    const isApprove = tokenRow.action === 'approve';
    const validStatuses: Record<string, string[]> = {
      gm_approve: ['Submitted'],
      director_approve: ['Submitted'], // After GM approved
      final_approve: ['Submitted'], // After Director approved
    };
    if (!validStatuses[tokenRow.stage]?.includes(tokenRow.status)) {
      throw badRequest(`Cannot ${tokenRow.action} PR in status: ${tokenRow.status}`);
    }

    // For reject, reason is required
    if (!isApprove && !reason?.trim()) {
      throw badRequest('Rejection reason is required');
    }

    // Mark token as used
    await withTransaction(async (client) => {
      await client.query(
        `UPDATE pr_approval_tokens SET used_at = now(), used_by_ip = $1 WHERE id = $2`,
        [req.ip ?? 'unknown', tokenRow.id],
      );

      // Update PR status
      const isFinal = tokenRow.stage === 'final_approve';
      if (isApprove) {
        if (tokenRow.stage === 'gm_approve') {
          await client.query(
            `UPDATE purchase_requests SET gm_approver_id = $2, gm_approved_at = now() WHERE id = $1`,
            [tokenRow.pr_id, tokenRow.approver_employee_id],
          );
        } else if (tokenRow.stage === 'director_approve') {
          await client.query(
            `UPDATE purchase_requests SET director_approver_id = $2, director_approved_at = now() WHERE id = $1`,
            [tokenRow.pr_id, tokenRow.approver_employee_id],
          );
        } else if (tokenRow.stage === 'final_approve') {
          await client.query(
            `UPDATE purchase_requests SET status = 'Approved', final_approver_id = $2, final_approved_at = now() WHERE id = $1`,
            [tokenRow.pr_id, tokenRow.approver_employee_id],
          );
        }
      } else {
        // Reject - goes back to Draft or Rejected status
        await client.query(
          `UPDATE purchase_requests SET status = 'Rejected', rejected_at = now(), rejection_reason = $2 WHERE id = $1`,
          [tokenRow.pr_id, reason?.trim()],
        );
      }

      // Send final decision email to requester (for final actions)
      if (isFinal || !isApprove) {
        const requesterRes = await client.query(
          `SELECT full_name, email FROM employees WHERE id = $1`,
          [tokenRow.created_by],
        );
        const requester = requesterRes.rows[0];
        if (requester) {
          const itemsRes = await client.query(`SELECT * FROM purchase_request_items WHERE pr_id = $1 ORDER BY sr_no`, [tokenRow.pr_id]);
          const signoffsRes = await client.query(`SELECT * FROM purchase_request_signoffs WHERE pr_id = $1`, [tokenRow.pr_id]);
          
          const ctx = {
            prId: tokenRow.pr_id,
            prNumber: tokenRow.pr_number,
            prDate: tokenRow.pr_date,
            remarks: tokenRow.remarks,
            items: itemsRes.rows,
            signoffs: signoffsRes.rows,
            createdByName: tokenRow.created_by_name ?? 'Unknown',
            createdByEmail: requester.email,
          };

          await sendFinalDecisionEmail(client, tokenRow.approver_employee_id, {
            ...ctx,
            requesterName: requester.full_name,
            requesterEmail: requester.email,
            finalStatus: isApprove ? 'Approved' : 'Rejected',
            rejectionReason: reason?.trim(),
          }, undefined, undefined);
        }
      }

      await writeAudit(client, {
        userId: tokenRow.approver_employee_id,
        userName: tokenRow.approver_name,
        action: isApprove ? 'pr.approved_via_email' : 'pr.rejected_via_email',
        module: 'pr',
        recordType: 'PR',
        recordRef: tokenRow.pr_number,
        newValue: { stage: tokenRow.stage, action: tokenRow.action, reason: reason ?? null },
      });
    });

    const actionLabel = isApprove ? 'Approved' : 'Rejected';
    res.send(`
      <html>
      <head>
        <title>${actionLabel} Confirmed</title>
        <style>
          body { font-family: Arial, sans-serif; max-width: 600px; margin: 40px auto; padding: 20px; text-align: center; }
          .card { border: 1px solid #ddd; border-radius: 8px; padding: 40px; }
          h1 { color: ${isApprove ? '#166534' : '#991b1b'}; }
          .success { color: ${isApprove ? '#16a34a' : '#dc2626'}; font-size: 18px; margin: 20px 0; }
        </style>
      </head>
      <body>
        <div class="card">
          <h1>${actionLabel}</h1>
          <p class="success">Purchase Request <strong>${tokenRow.pr_number}</strong> has been ${actionLabel.toLowerCase()}.</p>
          <p>This link can no longer be used.</p>
          ${!isApprove && reason ? `<p><strong>Reason:</strong> ${reason}</p>` : ''}
        </div>
      </body>
      </html>
    `);
  } catch (err) {
    next(err);
  }
});

/** POST /api/pr-mail/create-approval-tokens - Create approval tokens for email links */
const createTokensSchema = z.object({
  prId: z.number().int().positive(),
  stages: z.array(z.object({
    stage: z.enum(['gm_approve', 'director_approve', 'final_approve']),
    approverEmployeeId: z.number().int().positive(),
    action: z.enum(['approve', 'reject']),
  })).min(1),
});

prMailRouter.post('/create-approval-tokens', requirePermission('pr.edit'), validateBody(createTokensSchema), async (req, res, next) => {
  try {
    const user = currentEmployee(req);
    const { prId, stages } = req.body as z.infer<typeof createTokensSchema>;

    const prRes = await pool.query(
      `SELECT * FROM purchase_requests WHERE id = $1`,
      [prId],
    );
    const pr = prRes.rows[0];
    if (!pr) throw notFound();

    const baseUrl = config.PUBLIC_URL ?? config.FRONTEND_URL ?? 'http://localhost:5173';
    const tokens: Array<{ stage: string; action: string; approveUrl: string; rejectUrl: string }> = [];

    await withTransaction(async (client) => {
      for (const stage of stages) {
        const randomTokenStr = randomToken(32);
        const tokenHash = hashToken(randomTokenStr);
        const expiresAt = new Date(Date.now() + 72 * 60 * 60 * 1000); // 72 hours

        await client.query(
          `INSERT INTO pr_approval_tokens (pr_id, stage, approver_employee_id, action, token_hash, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [prId, stage.stage, stage.approverEmployeeId, stage.action, tokenHash, expiresAt],
        );

        // Build approve/reject URLs
        const base = `${baseUrl}/api/pr-mail/approve/${encodeURIComponent(randomTokenStr)}`;
        const action = stage.action === 'approve' ? 'approve' : 'reject';
        
        tokens.push({
          stage: stage.stage,
          action: stage.action,
          approveUrl: action === 'approve' ? base : '',
          rejectUrl: action === 'reject' ? base : '',
        });
      }

      await writeAudit(client, {
        userId: user.id,
        userName: user.fullName,
        action: 'pr.approval_tokens_created',
        module: 'pr',
        recordType: 'PR',
        recordRef: pr.pr_number,
        newValue: { stages: tokens.map(t => ({ stage: t.stage, action: t.action })) },
      });
    });

    res.json({ ok: true, tokens });
  } catch (err) {
    next(err);
  }
});

export { prMailRouter };