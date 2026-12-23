import { Router } from 'express';
import { z } from 'zod';
import type { EmployeeProfile, PurchaseRequestListItem, PurchaseRequestDetail, PurchaseRequestListPage, PrStatus, PrSortField } from '@trf/shared';
import { PR_STATUSES, PR_SORT_FIELDS, DEFAULT_PR_FILTERS, canAccessPr, canCreatePr, canEditPr, canDeletePr, canPrintPr, PurchaseRequestItem, PurchaseRequestSignoff } from '@trf/shared';
import { PoolClient } from 'pg';
import { pool, withTransaction } from '../db.js';
import { AppError, badRequest, forbidden, notFound, versionConflict } from '../lib/errors.js';
import { writeAudit } from '../lib/audit.js';
import { nextNumber } from '../lib/numbers.js';
import { dateOnly } from '../lib/dates.js';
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
  prDate: ISO_DATE.default(() => new Date().toISOString().slice(0, 10)),
  remarks: z.string().trim().max(4000).nullable().optional(),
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
      (SELECT count(*) FROM purchase_request_items pri WHERE pri.pr_id = pr.id) AS item_count
    `;

    const listFrom = `
      FROM purchase_requests pr
      LEFT JOIN employees e ON e.id = pr.created_by
    `;

    const rows = await pool.query<{
      id: number; pr_number: string; pr_date: string; status: string; remarks: string | null;
      created_by: number; created_by_name: string | null; created_at: Date; updated_at: Date; version: number; item_count: string;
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
      created_by: number; created_by_name: string | null; created_at: Date; updated_at: Date; version: number;
    }>(
      `SELECT pr.id, pr.pr_number, pr.pr_date, pr.status, pr.remarks,
              pr.created_by, e.full_name AS created_by_name, pr.created_at, pr.updated_at, pr.version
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

    const detail: PurchaseRequestDetail = {
      id: prRow.id,
      prNumber: prRow.pr_number,
      prDate: prRow.pr_date,
      status: prRow.status,
      remarks: prRow.remarks,
      createdBy: prRow.created_by,
      createdByName: prRow.created_by_name,
      createdAt: prRow.created_at.toISOString(),
      updatedAt: prRow.updated_at.toISOString(),
      version: prRow.version,
      itemCount: itemsResult.rows.length,
      items: itemsResult.rows,
      signoffs: signoffsResult.rows,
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

prsRouter.post('/', requirePermission('pr.create'), validateBody(createSchema), async (req, res, next) => {
  const user = currentEmployee(req);
  try {
    const body = req.body as z.infer<typeof createSchema>;

    const created = await withTransaction(async (client) => {
      const prNumber = await nextNumber(client, 'PR', Number((body.prDate as string).slice(0, 4)));

      const inserted = await client.query<{ id: number }>(
        `INSERT INTO purchase_requests (pr_number, pr_date, remarks, created_by, status)
         VALUES ($1, $2, $3, $4, 'Draft')
         RETURNING id`,
        [prNumber, body.prDate, body.remarks ?? null, user.id],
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
        recordType: 'PR', recordRef: prNumber,
        newValue: { prNumber, prDate: body.prDate, itemCount: body.items.length },
      });

      return { id, prNumber };
    });

    const detailRes = await pool.query<{
      id: number; pr_number: string; pr_date: string; status: PrStatus; remarks: string | null;
      created_by: number; created_by_name: string | null; created_at: Date; updated_at: Date; version: number;
    }>(
      `SELECT pr.id, pr.pr_number, pr.pr_date, pr.status, pr.remarks,
              pr.created_by, e.full_name AS created_by_name, pr.created_at, pr.updated_at, pr.version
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

    const detail: PurchaseRequestDetail = {
      id: detailRes.rows[0].id,
      prNumber: detailRes.rows[0].pr_number,
      prDate: detailRes.rows[0].pr_date,
      status: detailRes.rows[0].status,
      remarks: detailRes.rows[0].remarks,
      createdBy: detailRes.rows[0].created_by,
      createdByName: detailRes.rows[0].created_by_name,
      createdAt: detailRes.rows[0].created_at.toISOString(),
      updatedAt: detailRes.rows[0].updated_at.toISOString(),
      version: detailRes.rows[0].version,
      itemCount: itemsResult.rows.length,
      items: itemsResult.rows,
      signoffs: signoffsResult.rows,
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

      if (!canEditPr(user, { id: current.id, prNumber: current.pr_number, prDate: current.pr_date, status: current.status, remarks: current.remarks, createdBy: current.created_by, createdByName: '', createdAt: '', updatedAt: '', version: current.version, itemCount: 0 })) {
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
      created_by: number; created_by_name: string | null; created_at: Date; updated_at: Date; version: number;
    }>(
      `SELECT pr.id, pr.pr_number, pr.pr_date, pr.status, pr.remarks,
              pr.created_by, e.full_name AS created_by_name, pr.created_at, pr.updated_at, pr.version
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

    const detail: PurchaseRequestDetail = {
      id: detailRes.rows[0].id,
      prNumber: detailRes.rows[0].pr_number,
      prDate: detailRes.rows[0].pr_date,
      status: detailRes.rows[0].status,
      remarks: detailRes.rows[0].remarks,
      createdBy: detailRes.rows[0].created_by,
      createdByName: detailRes.rows[0].created_by_name,
      createdAt: detailRes.rows[0].created_at.toISOString(),
      updatedAt: detailRes.rows[0].updated_at.toISOString(),
      version: detailRes.rows[0].version,
      itemCount: itemsResult.rows.length,
      items: itemsResult.rows,
      signoffs: signoffsResult.rows,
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

      if (!canDeletePr(user, { id: current.id, prNumber: current.pr_number, prDate: '', status: current.status, remarks: null, createdBy: current.created_by, createdByName: '', createdAt: '', updatedAt: '', version: current.version, itemCount: 0 })) {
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

export { prsRouter };