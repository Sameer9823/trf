import { Router } from 'express';
import { z } from 'zod';
import type { EmployeeProfile, PurchaseRequestListItem, PurchaseRequestDetail, PurchaseRequestListPage, PrStatus, PrSortField } from '@trf/shared';
import { PR_STATUSES, PR_SORT_FIELDS, DEFAULT_PR_FILTERS, canAccessPr, canCreatePr, canEditPr, canDeletePr, canPrintPr, PurchaseRequestItem, PurchaseRequestSignoff } from '@trf/shared';
import { PoolClient } from 'pg';
import { pool, withTransaction } from '../db.js';
import { AppError, badRequest, forbidden, notFound, versionConflict } from '../lib/errors.js';
import { writeAudit } from '../lib/audit.js';
import { dateOnly } from '../lib/dates.js';
import { randomToken, hashToken } from '../lib/password.js';
import { config } from '../config.js';
import { sendPRSubmissionEmail, sendGMApprovalEmail, sendFinalDecisionEmail, generatePRPDF } from '../lib/pr-email.js';
import { authenticate, currentEmployee, requirePermission, validateBody } from '../middleware/auth.js';

const prsRouter = Router();
prsRouter.use(authenticate);

const ISO_DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the date format yyyy-mm-dd.');

const itemSchema = z.object({
  srNo: z.number().int().positive().optional(),
  itemDescription: z.string().trim().min(1, 'Item description is required.').max(2000),
  vendor: z.string().trim().max(500).nullable().optional(),
  supplier: z.string().trim().max(500).nullable().optional(),
  qty: z.number().positive({ message: 'Quantity must be greater than 0.' }),
  uom: z.string().trim().min(1, 'UOM is required.').max(50),
});

const signoffSchema = z.object({
  role: z.enum(['Requested By', 'Verified By', 'Approved By']),
  name: z.string().trim().max(200).nullable().optional(),
  designation: z.string().trim().max(200).nullable().optional(),
  signature: z.string().nullable().optional(),
});

const createSchema = z.object({
  prNumber: z.string().trim().min(1, 'PR Number is required.').max(50),
  prDate: ISO_DATE.default(() => new Date().toISOString().slice(0, 10)),
  remarks: z.string().trim().max(4000).nullable().optional(),
  status: z.enum(PR_STATUSES).default('Draft'),
  items: z.array(itemSchema).min(1, 'At least one item is required.'),
  signoffs: z.array(signoffSchema).optional(),
});

const updateSchema = createSchema.partial().extend({
  version: z.number().int().positive(),
  status: z.enum(PR_STATUSES).optional(),
});

const statusSchema = z.object({
  status: z.enum(PR_STATUSES),
  version: z.number().int().positive(),
  note: z.string().trim().max(500).nullable().optional(),
});

const prListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(25),
  search: z.string().trim().max(120).optional(),
  status: z.enum(PR_STATUSES).optional(),
  dateFrom: ISO_DATE.optional(),
  dateTo: ISO_DATE.optional(),
  sortBy: z.enum(PR_SORT_FIELDS).default('prDate'),
  sortDir: z.enum(['asc', 'desc']).default('desc'),
});

type PrListQuery = z.infer<typeof prListQuerySchema>;

const COLUMN: Record<string, string> = {
  prDate: 'pr_date',
  remarks: 'remarks',
  status: 'status',
};

function buildWhere(filters: PrListQuery, params: unknown[], employee: EmployeeProfile): string {
  const clauses: string[] = ['pr.deleted_at IS NULL'];

  if (!canAccessPr(employee) || employee.role !== 'Admin') {
    clauses.push('pr.created_by = $' + (params.length + 1));
    params.push(employee.id);
  }

  if (filters.search) {
    params.push(`%${filters.search.toLowerCase()}%`);
    const p = params.length;
    clauses.push(`(lower(pr.pr_number) LIKE $${p} OR lower(COALESCE(pr.remarks, '')) LIKE $${p}
      OR EXISTS (SELECT 1 FROM purchase_request_items pri WHERE pri.pr_id = pr.id AND lower(pri.item_description) LIKE $${p}))`);
  }
  if (filters.status) {
    params.push(filters.status);
    clauses.push(`pr.status = $${params.length}`);
  }
  if (filters.dateFrom) {
    params.push(filters.dateFrom);
    clauses.push(`pr.pr_date >= $${params.length}::date`);
  }
  if (filters.dateTo) {
    params.push(filters.dateTo);
    clauses.push(`pr.pr_date <= $${params.length}::date`);
  }

  return clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
}

prsRouter.get('/', requirePermission('pr.view'), async (req, res, next) => {
  try {
    const filters = prListQuerySchema.parse(req.query);
    const user = currentEmployee(req);
    const params: unknown[] = [];
    const whereSql = buildWhere(filters, params, user);

    const countResult = await pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM purchase_requests pr ${whereSql}`,
      params,
    );
    const total = Number(countResult.rows[0].count);

    const sortColumn = filters.sortBy === 'prNumber' ? 'pr.pr_number' : `pr.${COLUMN[filters.sortBy] ?? 'pr_date'}`;
    const dir = filters.sortDir === 'asc' ? 'ASC' : 'DESC';

    const listSelect = `
      pr.id, pr.pr_number, pr.pr_date, pr.status, pr.remarks,
      pr.created_by, e.full_name AS created_by_name,
      pr.created_at, pr.updated_at, pr.version,
      (SELECT count(*) FROM purchase_request_items pri WHERE pri.pr_id = pr.id) AS item_count,
      (SELECT pri.sr_no FROM purchase_request_items pri WHERE pri.pr_id = pr.id ORDER BY pri.sr_no LIMIT 1) AS first_sr_no,
      (SELECT pri.item_description FROM purchase_request_items pri WHERE pri.pr_id = pr.id ORDER BY pri.sr_no LIMIT 1) AS first_item_description,
      (SELECT pri.vendor FROM purchase_request_items pri WHERE pri.pr_id = pr.id ORDER BY pri.sr_no LIMIT 1) AS first_vendor,
      (SELECT pri.supplier FROM purchase_request_items pri WHERE pri.pr_id = pr.id ORDER BY pri.sr_no LIMIT 1) AS first_supplier,
      (SELECT pri.qty FROM purchase_request_items pri WHERE pri.pr_id = pr.id ORDER BY pri.sr_no LIMIT 1) AS first_qty,
      (SELECT pri.uom FROM purchase_request_items pri WHERE pri.pr_id = pr.id ORDER BY pri.sr_no LIMIT 1) AS first_uom
    `;

    const listFrom = `
      FROM purchase_requests pr
      LEFT JOIN employees e ON e.id = pr.created_by
    `;

    const rows = await pool.query<{
      id: number; pr_number: string; pr_date: string; status: string; remarks: string | null;
      created_by: number; created_by_name: string | null; created_at: Date; updated_at: Date; version: number; item_count: string;
      first_sr_no: number | null; first_item_description: string | null; first_vendor: string | null;
      first_supplier: string | null; first_qty: string | null; first_uom: string | null;
    }>(
      `SELECT ${listSelect} ${listFrom} ${whereSql}
        ORDER BY ${sortColumn} ${dir} NULLS LAST, pr.id DESC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, filters.pageSize, (filters.page - 1) * filters.pageSize],
    );

    const body: PurchaseRequestListPage = {
      items: rows.rows.map((row) => ({
        id: row.id,
        prNumber: row.pr_number,
        prDate: row.pr_date,
        status: row.status as PrStatus,
        remarks: row.remarks,
        createdBy: row.created_by,
        createdByName: row.created_by_name,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
        version: row.version,
        itemCount: Number(row.item_count),
        firstSrNo: row.first_sr_no,
        firstItemDescription: row.first_item_description,
        firstVendor: row.first_vendor,
        firstSupplier: row.first_supplier,
        firstQty: row.first_qty ? Number(row.first_qty) : null,
        firstUom: row.first_uom,
      })),
      total,
      page: filters.page,
      pageSize: filters.pageSize,
      pageCount: Math.max(1, Math.ceil(total / filters.pageSize)),
    };
    res.json(body);
  } catch (err) {
    if (err instanceof z.ZodError) return next(badRequest('Some filters are not valid.', { filters: err.issues[0].message }));
    next(err);
  }
});

prsRouter.get('/:id', requirePermission('pr.view'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw notFound();
    const user = currentEmployee(req);

    let whereClause = 'WHERE pr.id = $1';
    const params: unknown[] = [id];
    if (!canAccessPr(user) || user.role !== 'Admin') {
      whereClause += ' AND pr.created_by = $2';
      params.push(user.id);
    }

    const prResult = await pool.query<{
      id: number; pr_number: string; pr_date: string; status: PrStatus; remarks: string | null;
      created_by: number; created_by_name: string | null; created_by_email: string | null;
      created_at: Date; updated_at: Date; version: number;
      gm_approver_id: number | null; director_approver_id: number | null; final_approver_id: number | null;
      gm_approved_at: Date | null; director_approved_at: Date | null; final_approved_at: Date | null;
      rejected_at: Date | null; rejection_reason: string | null; email_status: string; last_email_error: string | null;
    }>(
      `SELECT pr.id, pr.pr_number, pr.pr_date, pr.status, pr.remarks,
              pr.created_by, e.full_name AS created_by_name, e.email AS created_by_email,
              pr.created_at, pr.updated_at, pr.version,
              pr.gm_approver_id, pr.director_approver_id, pr.final_approver_id,
              pr.gm_approved_at, pr.director_approved_at, pr.final_approved_at,
              pr.rejected_at, pr.rejection_reason, pr.email_status, pr.last_email_error
       FROM purchase_requests pr
       LEFT JOIN employees e ON e.id = pr.created_by
       ${whereClause}`,
      params,
    );
    const prRow = prResult.rows[0];
    if (!prRow) throw notFound();

    const itemsResult = await pool.query<PurchaseRequestItem>(
      `SELECT id, pr_id, sr_no, item_description, vendor, supplier, qty, uom, created_at, updated_at
       FROM purchase_request_items WHERE pr_id = $1 ORDER BY sr_no`,
      [id],
    );

    const signoffsResult = await pool.query<PurchaseRequestSignoff>(
      `SELECT id, pr_id, role, name, designation, signature, signed_at, signed_by
       FROM purchase_request_signoffs WHERE pr_id = $1`,
      [id],
    );

    const firstItem = itemsResult.rows[0];
    const detail: PurchaseRequestDetail = {
      id: prRow.id,
      prNumber: prRow.pr_number,
      prDate: prRow.pr_date,
      status: prRow.status,
      remarks: prRow.remarks,
      createdBy: prRow.created_by,
      createdByName: prRow.created_by_name,
      createdByEmail: prRow.created_by_email,
      createdAt: prRow.created_at.toISOString(),
      updatedAt: prRow.updated_at.toISOString(),
      version: prRow.version,
      itemCount: itemsResult.rows.length,
      items: (itemsResult.rows as any[]).map(mapItem),
      signoffs: (signoffsResult.rows as any[]).map(mapSignoff),
      gmApproverId: prRow.gm_approver_id,
      directorApproverId: prRow.director_approver_id,
      finalApproverId: prRow.final_approver_id,
      gmApprovedAt: prRow.gm_approved_at?.toISOString() ?? null,
      directorApprovedAt: prRow.director_approved_at?.toISOString() ?? null,
      finalApprovedAt: prRow.final_approved_at?.toISOString() ?? null,
      rejectedAt: prRow.rejected_at?.toISOString() ?? null,
      rejectionReason: prRow.rejection_reason,
      emailStatus: prRow.email_status,
      lastEmailError: prRow.last_email_error,
      firstSrNo: (firstItem as any)?.sr_no ?? null,
      firstItemDescription: (firstItem as any)?.item_description ?? null,
      firstVendor: (firstItem as any)?.vendor ?? null,
      firstSupplier: (firstItem as any)?.supplier ?? null,
      firstQty: (firstItem as any)?.qty ?? null,
      firstUom: (firstItem as any)?.uom ?? null,
    };
    res.json(detail);
  } catch (err) {
    next(err);
  }
});

const normalise = (value: unknown): unknown => {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
  }
  return value ?? null;
};

function mapItem(row: { id: number; pr_id: number; sr_no: number; item_description: string; vendor: string | null; supplier: string | null; qty: number | string; uom: string; created_at: Date; updated_at: Date }): PurchaseRequestItem {
  return {
    id: row.id,
    prId: row.pr_id,
    srNo: row.sr_no,
    itemDescription: row.item_description,
    vendor: row.vendor ?? null,
    supplier: row.supplier ?? null,
    qty: typeof row.qty === 'string' ? Number(row.qty) : row.qty,
    uom: row.uom,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function mapSignoff(row: { id: number; pr_id: number; role: string; name: string | null; designation: string | null; signature: string | null; signed_at: Date | null; signed_by: number | null }): PurchaseRequestSignoff {
  return {
    id: row.id,
    prId: row.pr_id,
    role: row.role as 'Requested By' | 'Verified By' | 'Approved By',
    name: row.name ?? null,
    designation: row.designation ?? null,
    signature: row.signature ?? null,
    signedAt: row.signed_at?.toISOString() ?? null,
    signedBy: row.signed_by ?? null,
  };
}

/** GET /api/prs/:id/pdf - Generate and download PR PDF */
prsRouter.get('/:id/pdf', requirePermission('pr.view'), async (req, res, next) => {
  try {
    const prId = Number(req.params.id);
    if (!Number.isInteger(prId) || prId <= 0) throw notFound();

    const prRes = await pool.query(
      `SELECT pr.*, e.full_name AS created_by_name, e.email AS created_by_email
       FROM purchase_requests pr
       JOIN employees e ON e.id = pr.created_by
       WHERE pr.id = $1`,
      [prId],
    );
    const prRow = prRes.rows[0];
    if (!prRow) throw notFound();

    const itemsRes = await pool.query(
      `SELECT * FROM purchase_request_items WHERE pr_id = $1 ORDER BY sr_no`,
      [prId],
    );
    const signoffsRes = await pool.query(
      `SELECT * FROM purchase_request_signoffs WHERE pr_id = $1`,
      [prId],
    );

    const ctx = {
      prId: prRow.id,
      prNumber: prRow.pr_number,
      prDate: prRow.pr_date,
      remarks: prRow.remarks,
      items: itemsRes.rows,
      signoffs: signoffsRes.rows,
      createdByName: prRow.created_by_name,
      createdByEmail: prRow.created_by_email,
    };

    const pdfBuffer = await generatePRPDF(ctx);
    const safeName = prRow.pr_number.replace(/[\\/:*?"<>|]/g, '-');

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="PR-${safeName}.pdf"`);
    res.send(pdfBuffer);
  } catch (err) {
    next(err);
  }
});

prsRouter.post('/', requirePermission('pr.create'), validateBody(createSchema), async (req, res, next) => {
  const user = currentEmployee(req);
  try {
    const body = req.body as z.infer<typeof createSchema>;

    const created = await withTransaction(async (client) => {
      const inserted = await client.query<{ id: number }>(
        `INSERT INTO purchase_requests (pr_number, pr_date, remarks, created_by, status)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id`,
        [body.prNumber, body.prDate, body.remarks ?? null, user.id, body.status ?? 'Draft'],
      );
      const id = inserted.rows[0].id;

      for (let i = 0; i < body.items.length; i++) {
        const item = body.items[i];
        await client.query(
          `INSERT INTO purchase_request_items (pr_id, sr_no, item_description, vendor, supplier, qty, uom)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [id, i + 1, item.itemDescription, item.vendor ?? null, item.supplier ?? null, item.qty, item.uom],
        );
      }

      const signoffsToCreate = body.signoffs ?? [
        { role: 'Requested By', name: user.fullName, designation: user.designation ?? null, signature: null },
        { role: 'Verified By', name: null, designation: null, signature: null },
        { role: 'Approved By', name: null, designation: null, signature: null },
      ];

      for (const signoff of signoffsToCreate) {
        await client.query(
          `INSERT INTO purchase_request_signoffs (pr_id, role, name, designation, signature, signed_at, signed_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [id, signoff.role, signoff.name, signoff.designation, signoff.signature, signoff.role === 'Requested By' ? new Date() : null, signoff.role === 'Requested By' ? user.id : null],
        );
      }

      await writeAudit(client, {
        userId: user.id, userName: user.fullName, action: 'pr.created', module: 'pr',
        recordType: 'PR', recordRef: body.prNumber,
        newValue: { prNumber: body.prNumber, prDate: body.prDate, itemCount: body.items.length },
      });

      return { id, prNumber: body.prNumber };
    });

    const detailRes = await pool.query<{
      id: number; pr_number: string; pr_date: string; status: PrStatus; remarks: string | null;
      created_by: number; created_by_name: string | null; created_by_email: string | null;
      created_at: Date; updated_at: Date; version: number;
      gm_approver_id: number | null; director_approver_id: number | null; final_approver_id: number | null;
      gm_approved_at: Date | null; director_approved_at: Date | null; final_approved_at: Date | null;
      rejected_at: Date | null; rejection_reason: string | null; email_status: string; last_email_error: string | null;
    }>(
      `SELECT pr.id, pr.pr_number, pr.pr_date, pr.status, pr.remarks,
              pr.created_by, e.full_name AS created_by_name, e.email AS created_by_email,
              pr.created_at, pr.updated_at, pr.version,
              pr.gm_approver_id, pr.director_approver_id, pr.final_approver_id,
              pr.gm_approved_at, pr.director_approved_at, pr.final_approved_at,
              pr.rejected_at, pr.rejection_reason, pr.email_status, pr.last_email_error
       FROM purchase_requests pr
       LEFT JOIN employees e ON e.id = pr.created_by
       WHERE pr.id = $1`,
      [created.id],
    );

    const itemsResult = await pool.query<PurchaseRequestItem>(
      `SELECT id, pr_id, sr_no, item_description, vendor, supplier, qty, uom, created_at, updated_at
       FROM purchase_request_items WHERE pr_id = $1 ORDER BY sr_no`,
      [created.id],
    );

    const signoffsResult = await pool.query<PurchaseRequestSignoff>(
      `SELECT id, pr_id, role, name, designation, signature, signed_at, signed_by
       FROM purchase_request_signoffs WHERE pr_id = $1`,
      [created.id],
    );

    const firstItem = itemsResult.rows[0];
    const row = detailRes.rows[0];
    const detail: PurchaseRequestDetail = {
      id: row.id,
      prNumber: row.pr_number,
      prDate: row.pr_date,
      status: row.status,
      remarks: row.remarks,
      createdBy: row.created_by,
      createdByName: row.created_by_name,
      createdByEmail: row.created_by_email,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
      version: row.version,
      itemCount: itemsResult.rows.length,
      items: (itemsResult.rows as any[]).map(mapItem),
      signoffs: (signoffsResult.rows as any[]).map(mapSignoff),
      gmApproverId: row.gm_approver_id,
      directorApproverId: row.director_approver_id,
      finalApproverId: row.final_approver_id,
      gmApprovedAt: row.gm_approved_at?.toISOString() ?? null,
      directorApprovedAt: row.director_approved_at?.toISOString() ?? null,
      finalApprovedAt: row.final_approved_at?.toISOString() ?? null,
      rejectedAt: row.rejected_at?.toISOString() ?? null,
      rejectionReason: row.rejection_reason,
      emailStatus: row.email_status,
      lastEmailError: row.last_email_error,
      firstSrNo: (firstItem as any)?.sr_no ?? null,
      firstItemDescription: (firstItem as any)?.item_description ?? null,
      firstVendor: (firstItem as any)?.vendor ?? null,
      firstSupplier: (firstItem as any)?.supplier ?? null,
      firstQty: (firstItem as any)?.qty ?? null,
      firstUom: (firstItem as any)?.uom ?? null,
    };

    res.status(201).json(detail);
  } catch (err) {
    next(err);
  }
});

prsRouter.patch('/:id', requirePermission('pr.edit'), validateBody(updateSchema), async (req, res, next) => {
  const user = currentEmployee(req);
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw notFound();

    const body = req.body as z.infer<typeof updateSchema>;

    const updated = await withTransaction(async (client) => {
      const before = await client.query<{
        id: number; pr_number: string; pr_date: string; status: PrStatus; remarks: string | null;
        created_by: number; created_at: Date; updated_at: Date; version: number; deleted_at: Date | null;
      }>(
        `SELECT id, pr_number, pr_date, status, remarks, created_by, created_at, updated_at, version, deleted_at
         FROM purchase_requests WHERE id = $1 FOR UPDATE`,
        [id],
      );
      const current = before.rows[0];
      if (!current) throw notFound();
      if (current.deleted_at) throw notFound();

      if (!canEditPr(user, { id: current.id, prNumber: current.pr_number, prDate: current.pr_date, status: current.status, remarks: current.remarks, createdBy: current.created_by, createdByName: '', createdAt: '', updatedAt: '', version: current.version, itemCount: 0, firstSrNo: null, firstItemDescription: null, firstVendor: null, firstSupplier: null, firstQty: null, firstUom: null })) {
        throw forbidden('You can only edit Draft PRs.');
      }

      const fields: string[] = [];
      const updateParams: unknown[] = [];

      if (body.prDate !== undefined) { fields.push(`pr_date = $${fields.length + 1}`); updateParams.push(normalise(body.prDate)); }
      if (body.remarks !== undefined) { fields.push(`remarks = $${fields.length + 1}`); updateParams.push(normalise(body.remarks)); }
      if (body.status !== undefined && body.status !== current.status) {
        fields.push(`status = $${fields.length + 1}`); updateParams.push(body.status);
        const action = body.status === 'Submitted' ? 'pr.submitted' : body.status === 'Approved' ? 'pr.approved' : body.status === 'Rejected' ? 'pr.rejected' : 'pr.updated';
        await writeAudit(client, {
          userId: user.id, userName: user.fullName, action, module: 'pr',
          recordType: 'PR', recordRef: current.pr_number,
          oldValue: { status: current.status }, newValue: { status: body.status },
        });
      }

      if (!fields.length && !body.items && !body.signoffs) throw badRequest('There is nothing to update.');

      if (fields.length) {
        updateParams.push(id, body.version);
        const result = await client.query<{ id: number }>(
          `UPDATE purchase_requests SET ${fields.join(', ')}, version = version + 1
           WHERE id = $${updateParams.length - 1} AND version = $${updateParams.length}
           RETURNING id`,
          updateParams,
        );
        if (result.rowCount === 0) throw versionConflict();
      }

      if (body.items) {
        await client.query(`DELETE FROM purchase_request_items WHERE pr_id = $1`, [id]);
        for (let i = 0; i < body.items.length; i++) {
          const item = body.items[i];
          await client.query(
            `INSERT INTO purchase_request_items (pr_id, sr_no, item_description, vendor, supplier, qty, uom)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [id, i + 1, item.itemDescription, item.vendor ?? null, item.supplier ?? null, item.qty, item.uom],
          );
        }
      }

      if (body.signoffs) {
        for (const signoff of body.signoffs) {
          await client.query(
            `UPDATE purchase_request_signoffs SET name = $3, designation = $4, signature = $5
             WHERE pr_id = $1 AND role = $2`,
            [id, signoff.role, signoff.name, signoff.designation, signoff.signature],
          );
        }
      }

      await writeAudit(client, {
        userId: user.id, userName: user.fullName, action: 'pr.updated', module: 'pr',
        recordType: 'PR', recordRef: current.pr_number,
        newValue: { prDate: body.prDate ?? current.pr_date, remarks: body.remarks ?? current.remarks, status: body.status ?? current.status },
      });

      return { id };
    });

    const detailRes = await pool.query<{
      id: number; pr_number: string; pr_date: string; status: PrStatus; remarks: string | null;
      created_by: number; created_by_name: string | null; created_by_email: string | null;
      created_at: Date; updated_at: Date; version: number;
      gm_approver_id: number | null; director_approver_id: number | null; final_approver_id: number | null;
      gm_approved_at: Date | null; director_approved_at: Date | null; final_approved_at: Date | null;
      rejected_at: Date | null; rejection_reason: string | null; email_status: string; last_email_error: string | null;
    }>(
      `SELECT pr.id, pr.pr_number, pr.pr_date, pr.status, pr.remarks,
              pr.created_by, e.full_name AS created_by_name, e.email AS created_by_email,
              pr.created_at, pr.updated_at, pr.version,
              pr.gm_approver_id, pr.director_approver_id, pr.final_approver_id,
              pr.gm_approved_at, pr.director_approved_at, pr.final_approved_at,
              pr.rejected_at, pr.rejection_reason, pr.email_status, pr.last_email_error
       FROM purchase_requests pr
       LEFT JOIN employees e ON e.id = pr.created_by
       WHERE pr.id = $1`,
      [updated.id],
    );

    const itemsResult = await pool.query<PurchaseRequestItem>(
      `SELECT id, pr_id, sr_no, item_description, vendor, supplier, qty, uom, created_at, updated_at
       FROM purchase_request_items WHERE pr_id = $1 ORDER BY sr_no`,
      [updated.id],
    );

    const signoffsResult = await pool.query<PurchaseRequestSignoff>(
      `SELECT id, pr_id, role, name, designation, signature, signed_at, signed_by
       FROM purchase_request_signoffs WHERE pr_id = $1`,
      [updated.id],
    );

    const firstItem = itemsResult.rows[0];
    const row = detailRes.rows[0];
    const detail: PurchaseRequestDetail = {
      id: row.id,
      prNumber: row.pr_number,
      prDate: row.pr_date,
      status: row.status,
      remarks: row.remarks,
      createdBy: row.created_by,
      createdByName: row.created_by_name,
      createdByEmail: row.created_by_email,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
      version: row.version,
      itemCount: itemsResult.rows.length,
      items: (itemsResult.rows as any[]).map(mapItem),
      signoffs: (signoffsResult.rows as any[]).map(mapSignoff),
      gmApproverId: row.gm_approver_id,
      directorApproverId: row.director_approver_id,
      finalApproverId: row.final_approver_id,
      gmApprovedAt: row.gm_approved_at?.toISOString() ?? null,
      directorApprovedAt: row.director_approved_at?.toISOString() ?? null,
      finalApprovedAt: row.final_approved_at?.toISOString() ?? null,
      rejectedAt: row.rejected_at?.toISOString() ?? null,
      rejectionReason: row.rejection_reason,
      emailStatus: row.email_status,
      lastEmailError: row.last_email_error,
      firstSrNo: (firstItem as any)?.sr_no ?? null,
      firstItemDescription: (firstItem as any)?.item_description ?? null,
      firstVendor: (firstItem as any)?.vendor ?? null,
      firstSupplier: (firstItem as any)?.supplier ?? null,
      firstQty: (firstItem as any)?.qty ?? null,
      firstUom: (firstItem as any)?.uom ?? null,
    };

    res.json(detail);
  } catch (err) {
    next(err);
  }
});

prsRouter.delete('/:id', requirePermission('pr.delete'), async (req, res, next) => {
  const user = currentEmployee(req);
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw notFound();

    await withTransaction(async (client) => {
      const before = await client.query<{ id: number; pr_number: string; status: PrStatus; created_by: number; version: number; deleted_at: Date | null }>(
        `SELECT id, pr_number, status, created_by, version, deleted_at FROM purchase_requests WHERE id = $1 FOR UPDATE`,
        [id],
      );
      const current = before.rows[0];
      if (!current) throw notFound();
      if (current.deleted_at) throw notFound();

      if (!canDeletePr(user, { id: current.id, prNumber: current.pr_number, prDate: '', status: current.status, remarks: null, createdBy: current.created_by, createdByName: '', createdAt: '', updatedAt: '', version: current.version, itemCount: 0, firstSrNo: null, firstItemDescription: null, firstVendor: null, firstSupplier: null, firstQty: null, firstUom: null })) {
        throw forbidden('You can only delete Draft PRs.');
      }

      await client.query(`UPDATE purchase_requests SET deleted_at = now(), deleted_by = $2 WHERE id = $1`, [id, user.id]);

      await writeAudit(client, {
        userId: user.id, userName: user.fullName, action: 'pr.deleted', module: 'pr',
        recordType: 'PR', recordRef: current.pr_number,
      });
    });

    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/** POST /api/prs/:id/submit - Submit PR for approval, sends email to GM */
const submitSchema = z.object({
  version: z.number().int().positive(),
  gmEmail: z.string().email(),
  ccEmail: z.string().email().optional().nullable(),
  subject: z.string().trim().max(500).optional(),
  message: z.string().trim().max(10000).optional().nullable(),
});

prsRouter.post('/:id/submit', requirePermission('pr.edit'), validateBody(submitSchema), async (req, res, next) => {
  const user = currentEmployee(req);
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw notFound();
    const body = req.body as z.infer<typeof submitSchema>;

    const updated = await withTransaction(async (client) => {
      const before = await client.query(
        `SELECT pr.*, e.full_name AS created_by_name, e.email AS created_by_email
         FROM purchase_requests pr
         JOIN employees e ON e.id = pr.created_by
         WHERE pr.id = $1 FOR UPDATE`,
        [id],
      );
      const pr = before.rows[0];
      if (!pr) throw notFound();
      if (pr.deleted_at) throw notFound();

      if (pr.created_by !== user.id && user.role !== 'Admin') {
        throw forbidden('Only the requester can submit this PR');
      }
      if (pr.status !== 'Draft') {
        throw badRequest('Only Draft PRs can be submitted');
      }

      const itemsRes = await client.query(
        `SELECT * FROM purchase_request_items WHERE pr_id = $1 ORDER BY sr_no`,
        [id],
      );
      const signoffsRes = await client.query(
        `SELECT * FROM purchase_request_signoffs WHERE pr_id = $1`,
        [id],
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

      // Create approval token for GM
      const gmToken = randomToken(32);
      const gmTokenHash = hashToken(gmToken);
      const expiresAt = new Date(Date.now() + 72 * 60 * 60 * 1000);
      
      await client.query(
        `INSERT INTO pr_approval_tokens (pr_id, stage, approver_employee_id, action, token_hash, expires_at)
         VALUES ($1, 'gm_approve', 
           (SELECT id FROM employees WHERE email = $2 AND is_active = TRUE LIMIT 1),
           'approve', $3, $4)`,
        [id, body.gmEmail, gmTokenHash, expiresAt],
      );

      const gmRes = await client.query(
        `SELECT id, full_name, email FROM employees WHERE email = $1 AND is_active = TRUE`,
        [body.gmEmail],
      );
      const gm = gmRes.rows[0];
      if (!gm) throw badRequest('GM not found or inactive');

      // Build approve/reject URLs
      const baseUrl = config.PUBLIC_URL ?? config.FRONTEND_URL ?? 'http://localhost:5173';
      const approveUrl = `${baseUrl}/api/pr-mail/approve/${encodeURIComponent(gmToken)}`;
      const rejectUrl = approveUrl; // Same link, action determined by token

      const result = await sendPRSubmissionEmail(client, user.id, ctx, body.gmEmail, body.ccEmail ?? undefined, body.subject, body.message ?? undefined);
      
      if (!result.success) {
        // Don't fail the submit if email fails, but record it
        await client.query(
          `UPDATE purchase_requests SET status = 'Submitted', email_status = 'failed', last_email_error = $2 WHERE id = $1`,
          [id, result.error],
        );
        return { pr, emailSent: false, emailError: result.error };
      }

      await client.query(
        `UPDATE purchase_requests SET status = 'Submitted', email_status = 'sent', gm_approver_id = $2, gm_approved_at = NULL WHERE id = $1`,
        [id, gm.id],
      );

      return { pr, emailSent: true, approveUrl, rejectUrl };
    });

    res.json({ ok: true, pr: updated.pr, emailSent: updated.emailSent, emailError: updated.emailError });
  } catch (err) {
    next(err);
  }
});

/** POST /api/prs/:id/approve - Approve PR at current stage */
const approveSchema = z.object({
  version: z.number().int().positive(),
  stage: z.enum(['gm_approve', 'director_approve', 'final_approve']),
  nextApproverEmail: z.string().email().optional().nullable(), // For gm_approve/director_approve
  ccEmail: z.string().email().optional().nullable(),
  subject: z.string().trim().max(500).optional(),
  message: z.string().trim().max(10000).optional().nullable(),
});

prsRouter.post('/:id/approve', requirePermission('pr.edit'), validateBody(approveSchema), async (req, res, next) => {
  const user = currentEmployee(req);
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw notFound();
    const body = req.body as z.infer<typeof approveSchema>;

    if (!['Admin', 'GM', 'Manager'].includes(user.role)) {
      throw forbidden('Only GM, Manager, or Admin can approve PRs');
    }

    const updated = await withTransaction(async (client) => {
      const before = await client.query(
        `SELECT pr.*, e.full_name AS created_by_name, e.email AS created_by_email
         FROM purchase_requests pr
         JOIN employees e ON e.id = pr.created_by
         WHERE pr.id = $1 FOR UPDATE`,
        [id],
      );
      const pr = before.rows[0];
      if (!pr) throw notFound();
      if (pr.deleted_at) throw notFound();

      const itemsRes = await client.query(`SELECT * FROM purchase_request_items WHERE pr_id = $1 ORDER BY sr_no`, [id]);
      const signoffsRes = await client.query(`SELECT * FROM purchase_request_signoffs WHERE pr_id = $1`, [id]);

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

      if (body.stage === 'gm_approve') {
        if (pr.status !== 'Submitted' || pr.gm_approver_id) {
          throw badRequest('PR is not awaiting GM approval');
        }
        if (pr.gm_approver_id !== user.id && user.role !== 'Admin') {
          throw forbidden('Only the assigned GM can approve at this stage');
        }

        await client.query(
          `UPDATE purchase_requests SET gm_approver_id = $2, gm_approved_at = now() WHERE id = $1`,
          [id, user.id],
        );

        // If there's a next approver (Director), create token and send email
        if (body.nextApproverEmail) {
          const dirRes = await client.query(
            `SELECT id, full_name, email FROM employees WHERE email = $1 AND is_active = TRUE`,
            [body.nextApproverEmail],
          );
          const dir = dirRes.rows[0];
          if (!dir) throw badRequest('Director not found or inactive');

          const dirToken = randomToken(32);
          const dirTokenHash = hashToken(dirToken);
          const expiresAt = new Date(Date.now() + 72 * 60 * 60 * 1000);
          
          await client.query(
            `INSERT INTO pr_approval_tokens (pr_id, stage, approver_employee_id, action, token_hash, expires_at)
             VALUES ($1, 'director_approve', $2, 'approve', $3, $4)`,
            [id, dir.id, dirTokenHash, expiresAt],
          );

          const baseUrl = config.PUBLIC_URL ?? config.FRONTEND_URL ?? 'http://localhost:5173';
          const approveUrl = `${baseUrl}/api/pr-mail/approve/${encodeURIComponent(dirToken)}`;
          const rejectUrl = approveUrl;

          const gmRes = await client.query(`SELECT full_name, email FROM employees WHERE id = $1`, [user.id]);
          const gm = gmRes.rows[0];

          await sendGMApprovalEmail(client, user.id, {
            ...ctx,
            gmName: gm?.full_name ?? '',
            gmEmail: gm?.email ?? '',
            directorName: dir.full_name,
            directorEmail: dir.email,
            approveUrl,
            rejectUrl,
          }, dir.email, body.ccEmail ?? undefined, body.subject, body.message ?? undefined);

          await client.query(
            `UPDATE purchase_requests SET director_approver_id = $2 WHERE id = $1`,
            [id, dir.id],
          );
        } else {
          // No director - create final approval token for GM/Admin
          const finalToken = randomToken(32);
          const finalTokenHash = hashToken(finalToken);
          const expiresAt = new Date(Date.now() + 72 * 60 * 60 * 1000);
          
          await client.query(
            `INSERT INTO pr_approval_tokens (pr_id, stage, approver_employee_id, action, token_hash, expires_at)
             VALUES ($1, 'final_approve', $2, 'approve', $3, $4)`,
            [id, user.id, finalTokenHash, expiresAt],
          );
        }

        return { pr };
      }

      if (body.stage === 'director_approve') {
        if (pr.status !== 'Submitted' || !pr.gm_approver_id || pr.director_approver_id) {
          throw badRequest('PR is not awaiting Director approval');
        }
        if (pr.director_approver_id !== user.id && user.role !== 'Admin') {
          throw forbidden('Only the assigned Director can approve at this stage');
        }

        await client.query(
          `UPDATE purchase_requests SET director_approver_id = $2, director_approved_at = now() WHERE id = $1`,
          [id, user.id],
        );

        // Create final approval token
        const finalToken = randomToken(32);
        const finalTokenHash = hashToken(finalToken);
        const expiresAt = new Date(Date.now() + 72 * 60 * 60 * 1000);
        
        await client.query(
          `INSERT INTO pr_approval_tokens (pr_id, stage, approver_employee_id, action, token_hash, expires_at)
           VALUES ($1, 'final_approve', $2, 'approve', $3, $4)`,
          [id, user.id, finalTokenHash, expiresAt],
        );

        return { pr };
      }

      if (body.stage === 'final_approve') {
        if (pr.status !== 'Submitted' || !pr.director_approver_id || pr.final_approver_id) {
          throw badRequest('PR is not awaiting final approval');
        }
        if (!['Admin', 'GM'].includes(user.role)) {
          throw forbidden('Only GM or Admin can give final approval');
        }

        // Send final approval email to requester
        const requesterRes = await client.query(`SELECT full_name, email FROM employees WHERE id = $1`, [pr.created_by]);
        const requester = requesterRes.rows[0];
        if (!requester) throw notFound('Requester not found');

        const itemsRes = await client.query(`SELECT * FROM purchase_request_items WHERE pr_id = $1 ORDER BY sr_no`, [id]);
        const signoffsRes = await client.query(`SELECT * FROM purchase_request_signoffs WHERE pr_id = $1`, [id]);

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

        await sendFinalDecisionEmail(client, user.id, {
          ...ctx,
          requesterName: requester.full_name,
          requesterEmail: requester.email,
          finalStatus: 'Approved',
        }, body.subject, body.message ?? undefined);

        await client.query(
          `UPDATE purchase_requests SET status = 'Approved', final_approver_id = $2, final_approved_at = now() WHERE id = $1`,
          [id, user.id],
        );

        return { pr };
      }

      throw badRequest(`Unknown approval stage: ${body.stage}`);
    });

    res.json({ ok: true, pr: updated.pr });
  } catch (err) {
    next(err);
  }
});

/** POST /api/prs/:id/reject - Reject PR at current stage */
const rejectSchema = z.object({
  version: z.number().int().positive(),
  stage: z.enum(['gm_approve', 'director_approve', 'final_approve']),
  reason: z.string().trim().min(1, 'Rejection reason is required').max(2000),
  subject: z.string().trim().max(500).optional(),
  message: z.string().trim().max(10000).optional().nullable(),
});

prsRouter.post('/:id/reject', requirePermission('pr.edit'), validateBody(rejectSchema), async (req, res, next) => {
  const user = currentEmployee(req);
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw notFound();
    const body = req.body as z.infer<typeof rejectSchema>;

    if (!['Admin', 'GM', 'Manager'].includes(user.role)) {
      throw forbidden('Only GM, Manager, or Admin can reject PRs');
    }

    const updated = await withTransaction(async (client) => {
      const before = await client.query(
        `SELECT pr.*, e.full_name AS created_by_name, e.email AS created_by_email
         FROM purchase_requests pr
         JOIN employees e ON e.id = pr.created_by
         WHERE pr.id = $1 FOR UPDATE`,
        [id],
      );
      const pr = before.rows[0];
      if (!pr) throw notFound();
      if (pr.deleted_at) throw notFound();

      const itemsRes = await client.query(`SELECT * FROM purchase_request_items WHERE pr_id = $1 ORDER BY sr_no`, [id]);
      const signoffsRes = await client.query(`SELECT * FROM purchase_request_signoffs WHERE pr_id = $1`, [id]);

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

      // Validate stage
      if (body.stage === 'gm_approve' && (pr.status !== 'Submitted' || pr.gm_approver_id)) {
        throw badRequest('PR is not awaiting GM approval');
      }
      if (body.stage === 'director_approve' && (pr.status !== 'Submitted' || !pr.gm_approver_id || pr.director_approver_id)) {
        throw badRequest('PR is not awaiting Director approval');
      }
      if (body.stage === 'final_approve' && (pr.status !== 'Submitted' || !pr.director_approver_id || pr.final_approver_id)) {
        throw badRequest('PR is not awaiting final approval');
      }

      // Send rejection email to requester
      const requesterRes = await client.query(`SELECT full_name, email FROM employees WHERE id = $1`, [pr.created_by]);
      const requester = requesterRes.rows[0];
      if (!requester) throw notFound('Requester not found');

      await sendFinalDecisionEmail(client, user.id, {
        ...ctx,
        requesterName: requester.full_name,
        requesterEmail: requester.email,
        finalStatus: 'Rejected',
        rejectionReason: body.reason,
      }, body.subject, body.message ?? undefined);

      await client.query(
        `UPDATE purchase_requests SET status = 'Rejected', rejected_at = now(), rejection_reason = $2 WHERE id = $1`,
        [id, body.reason],
      );

      return { pr };
    });

    res.json({ ok: true, pr: updated.pr });
  } catch (err) {
    next(err);
  }
});

export { prsRouter };