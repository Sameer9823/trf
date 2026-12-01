import { Router } from 'express';
import { z } from 'zod';
import type {
  AnalystResultRow, ArdTestAssignmentStatus, DashboardPayload, EmployeeProfile, StatusSlice, TrfEmployeeRow,
  MonthlyDashboardPayload, MonthlyEmployeeRow, MonthlyTeamTotals,
} from '@trf/shared';
import { ARD_TEST_ASSIGNMENT_STATUSES, ArdWorkflowStatus, COA_STATUSES, roleHasPermission } from '@trf/shared';
import { pool } from '../db.js';
import { today as todayLocal } from '../lib/dates.js';
import { OVERDUE_SQL } from '../lib/trf-query.js';
import { scopeFor, trfScopeClause } from '../lib/trf-scope.js';
import { ARD_IN_PROGRESS_SQL, ARD_OPEN_SQL, TEST_OVERDUE_SQL } from '../lib/ard-workload-sql.js';
import { authenticate, currentEmployee, requirePermission } from '../middleware/auth.js';

export const dashboardRouter = Router();
dashboardRouter.use(authenticate);

/**
 * COA is not in use yet. The certificate code stays, but the dashboard hides the
 * Certificates card, the Certificate status panel and the COA Pending stage
 * behind this one constant.
 */
const SHOW_COA = false;

/**
 * Everything a dashboard shows is counted here, in SQL. TRF figures use exactly
 * the TRF list's scope (created/assigned, plus the ARD approved-remarks rule);
 * test and analyst figures use the ARD assignment scope (analyst_id = me). A
 * role that cannot see a record must not be able to count it either.
 */
interface Scope { employeeId: number }

function scopeForDashboard(employee: EmployeeProfile): Scope | null {
  return roleHasPermission(employee.role, 'trf.viewAll') ? null : { employeeId: employee.id };
}

/** Zero-filled so the client never has to fill gaps, and every status is present once. */
function fillSlices<T extends string>(
  rows: { status: T; count: string }[],
  statuses: readonly T[],
): StatusSlice<T>[] {
  const found = new Map(rows.map((r) => [r.status, Number(r.count)]));
  return statuses.map((status) => ({ status, count: found.get(status) ?? 0 }));
}

/** Validates YYYY-MM and rejects future months. */
const monthQuerySchema = z.object({
  month: z.string().regex(/^\d{4}-\d{2}$/, 'Use the month format YYYY-MM.').optional(),
  employeeId: z.coerce.number().int().positive().optional(),
});

dashboardRouter.get('/', requirePermission('dashboard.view'), async (req, res, next) => {
  const employee = currentEmployee(req);
  try {
    const scope = scopeForDashboard(employee);
    const trfScope = scopeFor(employee);

    // TRF figures: identical scope to the TRF list (buildWhere in routes/trfs.ts).
    const trfParams: unknown[] = [];
    const trfScopeSql = trfScopeClause(trfScope, trfParams);
    const trfWhere = `WHERE t.deleted_at IS NULL${trfScopeSql ? ` AND ${trfScopeSql}` : ''}`;

    const totalsResult = await pool.query<Record<string, string>>(
      `SELECT
         count(*)::text AS trf_total,
         count(*) FILTER (WHERE t.workflow_status = 'Completed')::text AS trf_completed,
         count(*) FILTER (WHERE ${OVERDUE_SQL})::text AS trf_overdue
       FROM trfs t ${trfWhere}`, trfParams);

    // ARD test figures: analyst scope only (never a colleague's tests).
    const testParams: unknown[] = [todayLocal()];
    const testScope = scope ? (testParams.push(scope.employeeId), `WHERE ataa.analyst_id = $${testParams.length}`) : '';
    const testFrom = `
      FROM ard_test_assignment_analysts ataa
      JOIN ard_test_assignments ata ON ata.id = ataa.assignment_id
      LEFT JOIN ard_assignment_results r ON r.assignment_id = ata.id`;

    const testResult = await pool.query<Record<string, string>>(
      `SELECT
         count(*) FILTER (WHERE ${ARD_OPEN_SQL})::text AS open_tests,
         count(*) FILTER (WHERE ${TEST_OVERDUE_SQL})::text AS delayed_tests
       ${testFrom} ${testScope}`, testParams);

    // Certificate figures are zero while SHOW_COA is false; the code path stays.
    let coaAwaitingIssue = 0;
    let coaIssued = 0;
    let coaSlices: StatusSlice<(typeof COA_STATUSES)[number]>[] = [];
    if (SHOW_COA) {
      const coaParams: unknown[] = [];
      const coaScope = scope
        ? (coaParams.push(scope.employeeId), `WHERE (c.prepared_by = $${coaParams.length} OR c.approved_by = $${coaParams.length})`)
        : '';
      const coaResult = await pool.query<Record<string, string>>(
        `SELECT
           count(*) FILTER (WHERE c.status IN ('Draft', 'Under Review', 'Approved'))::text AS awaiting_issue,
           count(*) FILTER (WHERE c.status = 'Issued')::text AS issued
         FROM coas c ${coaScope}`, coaParams);
      coaAwaitingIssue = Number(coaResult.rows[0].awaiting_issue);
      coaIssued = Number(coaResult.rows[0].issued);
      const coaRows = await pool.query<{ status: (typeof COA_STATUSES)[number]; count: string }>(
        `SELECT c.status, count(*)::text AS count FROM coas c ${coaScope} GROUP BY c.status`, coaParams);
      coaSlices = fillSlices(coaRows.rows, COA_STATUSES);
    }

    // generate_series gives exactly twelve months including the ones with no work.
    // The scope sits in the JOIN, not the WHERE, so an empty month still appears.
    const monthParams: unknown[] = [];
    const monthScopeSql = trfScopeClause(trfScope, monthParams);
    const monthlyResult = await pool.query<{ month: string; count: string }>(
      `SELECT to_char(m.month, 'YYYY-MM') AS month, count(t.id)::text AS count
       FROM generate_series(
         date_trunc('month', CURRENT_DATE) - INTERVAL '11 months',
         date_trunc('month', CURRENT_DATE),
         INTERVAL '1 month') AS m(month)
       LEFT JOIN trfs t ON date_trunc('month', t.trf_date) = m.month
         AND t.deleted_at IS NULL${monthScopeSql ? ` AND ${monthScopeSql}` : ''}
       GROUP BY m.month ORDER BY m.month ASC`, monthParams);

    const trfSlices = await pool.query<{ status: ArdWorkflowStatus; count: string }>(
      `SELECT t.workflow_status AS status, count(*)::text AS count FROM trfs t
       ${trfWhere} GROUP BY t.workflow_status`, trfParams);

    // The status mix needs only the analyst scope, not today.
    const mixParams: unknown[] = [];
    const mixScope = scope ? (mixParams.push(scope.employeeId), `WHERE ataa.analyst_id = $${mixParams.length}`) : '';
    const analysisSlices = await pool.query<{ status: ArdTestAssignmentStatus; count: string }>(
      `SELECT ata.status AS status, count(*)::text AS count
       ${testFrom} ${mixScope} GROUP BY ata.status`, mixParams);

    // Workload is per analyst from the ARD tables. A scoped viewer sees only
    // their own row rather than the whole laboratory.
    const workload = await pool.query<AnalystResultRow>(
      `SELECT e.id AS "employeeId", e.full_name AS "employeeName",
         count(*) FILTER (WHERE ata.status = 'Assigned')::int AS assigned,
         count(*) FILTER (WHERE ${ARD_IN_PROGRESS_SQL})::int AS "inProgress",
         count(*) FILTER (WHERE r.review_status = 'Submitted')::int AS submitted,
         count(*) FILTER (WHERE r.review_status = 'Approved')::int AS approved,
         count(*) FILTER (WHERE r.review_status = 'Rejected')::int AS rejected,
         count(*) FILTER (WHERE r.review_status = 'Approved' AND r.outcome = 'Pass')::int AS passed,
         count(*) FILTER (WHERE r.review_status = 'Approved' AND r.outcome = 'Fail')::int AS failed,
         count(*) FILTER (WHERE ${TEST_OVERDUE_SQL})::int AS delayed
       FROM ard_test_assignment_analysts ataa
       JOIN employees e ON e.id = ataa.analyst_id
       JOIN ard_test_assignments ata ON ata.id = ataa.assignment_id
       LEFT JOIN ard_assignment_results r ON r.assignment_id = ata.id
       ${testScope}
       GROUP BY e.id, e.full_name
       ORDER BY count(*) FILTER (WHERE ${ARD_OPEN_SQL}) DESC, e.full_name ASC`, testParams);

    // Per-analyst TRF completion: distinct TRFs the analyst works on, and how
    // many of those reached Completed (ARD Final Status).
    const trfByEmployee = await pool.query<TrfEmployeeRow>(
      `SELECT e.id AS "employeeId", e.full_name AS "employeeName",
         count(DISTINCT ata.trf_id) FILTER (WHERE t.workflow_status = 'Completed')::int AS completed,
         count(DISTINCT ata.trf_id)::int AS total
       FROM ard_test_assignment_analysts ataa
       JOIN employees e ON e.id = ataa.analyst_id
       JOIN ard_test_assignments ata ON ata.id = ataa.assignment_id
       JOIN trfs t ON t.id = ata.trf_id
       WHERE ata.status <> 'Cancelled' AND t.deleted_at IS NULL${scope ? ` AND ataa.analyst_id = $${1}` : ''}
       GROUP BY e.id, e.full_name
       ORDER BY completed DESC, e.full_name ASC`, scope ? [scope.employeeId] : []);

    const trf = totalsResult.rows[0];
    const tests = testResult.rows[0];

    const payload: DashboardPayload = {
      scope: scope ? 'own' : 'all',
      totals: {
        trfTotal: Number(trf.trf_total),
        trfCompleted: Number(trf.trf_completed),
        trfOverdue: Number(trf.trf_overdue),
        analysisOpenTests: Number(tests.open_tests),
        analysisDelayedTests: Number(tests.delayed_tests),
        coaAwaitingIssue,
        coaIssued,
      },
      trfStatus: fillSlices(trfSlices.rows, ArdWorkflowStatus),
      analysisStatus: fillSlices(analysisSlices.rows, ARD_TEST_ASSIGNMENT_STATUSES),
      coaStatus: coaSlices,
      showCoa: SHOW_COA,
      monthlyTrfs: monthlyResult.rows.map((r) => ({
        month: r.month,
        label: monthLabel(r.month),
        count: Number(r.count),
      })),
      workload: workload.rows,
      trfByEmployee: trfByEmployee.rows,
      generatedAt: new Date().toISOString(),
    };

    res.json(payload);
  } catch (err) {
    next(err);
  }
});

/**
 * Monthly performance scorecard.
 * Counts every figure in SQL for the given month (YYYY-MM).
 * Roles with trf.viewAll (AGM, Manager, Admin) see all active employees + team totals.
 * Other roles see only their own row; passing another employeeId returns 403.
 */
dashboardRouter.get('/monthly', requirePermission('dashboard.view'), async (req, res, next) => {
  const employee = currentEmployee(req);
  try {
    // Validate query parameters
    const queryResult = monthQuerySchema.safeParse(req.query);
    if (!queryResult.success) {
      return res.status(400).json({ ok: false, message: queryResult.error.issues[0].message });
    }

    const { month: monthParam, employeeId: requestedEmployeeId } = queryResult.data;

    // Resolve the target month (defaults to current month in server local time)
    const now = new Date();
    const targetMonth = monthParam ?? `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const [yearStr, monthStr] = targetMonth.split('-');
    const year = Number(yearStr);
    const month = Number(monthStr);

    // Reject future months
    const currentYear = now.getFullYear();
    const currentMonth = now.getMonth() + 1;
    if (year > currentYear || (year === currentYear && month > currentMonth)) {
      return res.status(400).json({ ok: false, message: 'Cannot view future months.' });
    }

    // Month boundaries in India time (half-open interval: [start, next_month_start))
    // Using AT TIME ZONE 'Asia/Kolkata' to ensure correct month edges regardless of server zone
    const monthStartIndia = `${year}-${String(month).padStart(2, '0')}-01`;
    const nextMonthStartIndia = month === 12
      ? `${year + 1}-01-01`
      : `${year}-${String(month + 1).padStart(2, '0')}-01`;

    // Has the month ended? (server local date > month last day)
    const todayStr = todayLocal();
    const lastDay = new Date(year, month, 0).getDate();
    const monthEnded = todayStr > `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;

    const canViewAll = roleHasPermission(employee.role, 'trf.viewAll');
    const targetEmployeeId = canViewAll ? (requestedEmployeeId ?? null) : employee.id;

    // If a scoped user requests another employee, forbid
    if (!canViewAll && requestedEmployeeId && requestedEmployeeId !== employee.id) {
      return res.status(403).json({ ok: false, message: 'You may only view your own monthly performance.' });
    }

    // Build the employee filter clause
    const empFilter = targetEmployeeId ? `AND e.id = $1` : '';
    const empParams = targetEmployeeId ? [targetEmployeeId] : [];

    // Get active employees in scope (for canViewAll: all active; for scoped: just the one)
    const employeesResult = await pool.query<{ id: number; full_name: string }>(
      `SELECT id, full_name FROM employees WHERE is_active = TRUE ${empFilter} ORDER BY full_name ASC`,
      empParams);

    const employees = employeesResult.rows;

    // Single comprehensive query: compute all metrics per analyst in one pass
    // Uses half-open month ranges in India time: [month_start, next_month_start)
    // Returns one row per employee even when they have no activity (LEFT JOIN on employees)
    const monthParams = [
      monthStartIndia,      // $1 month start (India date)
      nextMonthStartIndia,  // $2 next month start (India date)
      ...empParams,         // $3... employee filter (if scoped)
    ];
    const monthScopeSql = targetEmployeeId ? `AND e.id = $3` : '';

    const result = await pool.query<{
      employee_id: number;
      employee_name: string;
      trfs_created: string;
      trfs_worked_on: string;
      trfs_completed: string;
      tests_assigned: string;
      tests_submitted: string;
      tests_approved: string;
      tests_rejected: string;
      tests_retests: string;
      tests_open_at_month_end: string;
      tests_overdue_at_month_end: string;
      accuracy_pct: string | null;
      first_time_right_pct: string | null;
      outcome_pass: string;
      outcome_fail: string;
      outcome_na: string;
      avg_turnaround_days: string | null;
    }>(`
      WITH
      -- Base: active employees in scope
      base_employees AS (
        SELECT id AS employee_id, full_name AS employee_name
        FROM employees
        WHERE is_active = TRUE
        ${monthScopeSql}
      ),
      -- TRFs created by employee in the month (trf_date is DATE, cast to India TZ for month boundary)
      trfs_created_cte AS (
        SELECT t.created_by AS analyst_id, count(*)::int AS cnt
        FROM trfs t
        WHERE t.deleted_at IS NULL
          AND (t.trf_date AT TIME ZONE 'Asia/Kolkata') >= $1::date
          AND (t.trf_date AT TIME ZONE 'Asia/Kolkata') < $2::date
        GROUP BY t.created_by
      ),
      -- TRFs where employee ran at least one test in the month (assignment created in month)
      trfs_worked_cte AS (
        SELECT ataa.analyst_id, count(DISTINCT ata.trf_id)::int AS cnt
        FROM ard_test_assignments ata
        JOIN ard_test_assignment_analysts ataa ON ataa.assignment_id = ata.id
        WHERE ata.assigned_at >= $1::timestamptz
          AND ata.assigned_at < $2::timestamptz
          AND ata.status <> 'Cancelled'
        GROUP BY ataa.analyst_id
      ),
      -- TRFs completed (locked/finalized) in the month that employee worked on
      trfs_completed_cte AS (
        SELECT ataa.analyst_id, count(DISTINCT ata.trf_id)::int AS cnt
        FROM ard_test_assignments ata
        JOIN ard_test_assignment_analysts ataa ON ataa.assignment_id = ata.id
        JOIN trfs t ON t.id = ata.trf_id
        WHERE t.workflow_status = 'Completed'
          AND t.deleted_at IS NULL
          AND ata.status <> 'Cancelled'
          AND t.locked_at >= $1::timestamptz
          AND t.locked_at < $2::timestamptz
        GROUP BY ataa.analyst_id
      ),
      -- Test assignments for employees in the month (assigned_at in month)
      assignments_cte AS (
        SELECT ataa.analyst_id,
               count(*)::int AS assigned_cnt,
               count(*) FILTER (WHERE r.submitted_at IS NOT NULL)::int AS submitted_cnt,
               count(*) FILTER (WHERE r.review_status = 'Approved'
                                    AND r.reviewed_at >= $1::timestamptz
                                    AND r.reviewed_at < $2::timestamptz)::int AS approved_cnt,
               count(*) FILTER (WHERE r.review_status = 'Approved' AND r.outcome = 'Pass')::int AS outcome_pass,
               count(*) FILTER (WHERE r.review_status = 'Approved' AND r.outcome = 'Fail')::int AS outcome_fail,
               count(*) FILTER (WHERE r.review_status = 'Approved' AND r.outcome = 'NA')::int AS outcome_na,
               avg(EXTRACT(EPOCH FROM (r.submitted_at - ata.assigned_at)) / 86400)::numeric(10,2) AS avg_turnaround
        FROM ard_test_assignments ata
        JOIN ard_test_assignment_analysts ataa ON ataa.assignment_id = ata.id
        LEFT JOIN ard_assignment_results r ON r.assignment_id = ata.id
        WHERE ata.assigned_at >= $1::timestamptz
          AND ata.assigned_at < $2::timestamptz
          AND ata.status <> 'Cancelled'
        GROUP BY ataa.analyst_id
      ),
      -- Rejection events from history in the month (RESULT_REJECTED action)
      rejections_cte AS (
        SELECT ataa.analyst_id, count(DISTINCT ath.assignment_id)::int AS cnt
        FROM ard_test_assignment_history ath
        JOIN ard_test_assignments ata ON ata.id = ath.assignment_id
        JOIN ard_test_assignment_analysts ataa ON ataa.assignment_id = ata.id
        WHERE ath.action = 'RESULT_REJECTED'
          AND ath.changed_at >= $1::timestamptz
          AND ath.changed_at < $2::timestamptz
        GROUP BY ataa.analyst_id
      ),
      -- Retest events (STATUS_CHANGED to Re-test Required) in the month
      retests_cte AS (
        SELECT ataa.analyst_id, count(DISTINCT ath.assignment_id)::int AS cnt
        FROM ard_test_assignment_history ath
        JOIN ard_test_assignments ata ON ata.id = ath.assignment_id
        JOIN ard_test_assignment_analysts ataa ON ataa.assignment_id = ata.id
        WHERE ath.action = 'STATUS_CHANGED'
          AND ath.new_status = 'Re-test Required'
          AND ath.changed_at >= $1::timestamptz
          AND ath.changed_at < $2::timestamptz
        GROUP BY ataa.analyst_id
      ),
      -- First-time-right numerator: approved results in month with no earlier rejection before approval
      ftr_numerator_cte AS (
        SELECT ataa.analyst_id, count(*)::int AS cnt
        FROM ard_assignment_results r
        JOIN ard_test_assignments ata ON ata.id = r.assignment_id
        JOIN ard_test_assignment_analysts ataa ON ataa.assignment_id = ata.id
        WHERE r.review_status = 'Approved'
          AND r.reviewed_at >= $1::timestamptz
          AND r.reviewed_at < $2::timestamptz
          AND NOT EXISTS (
            SELECT 1 FROM ard_test_assignment_history ath
            WHERE ath.assignment_id = r.assignment_id
              AND ath.action = 'RESULT_REJECTED'
              AND ath.changed_at < r.reviewed_at
          )
        GROUP BY ataa.analyst_id
      ),
      -- First-time-right denominator: total approved results in the month
      ftr_denominator_cte AS (
        SELECT ataa.analyst_id, count(*)::int AS cnt
        FROM ard_assignment_results r
        JOIN ard_test_assignments ata ON ata.id = r.assignment_id
        JOIN ard_test_assignment_analysts ataa ON ataa.assignment_id = ata.id
        WHERE r.review_status = 'Approved'
          AND r.reviewed_at >= $1::timestamptz
          AND r.reviewed_at < $2::timestamptz
        GROUP BY ataa.analyst_id
      ),
      -- Accuracy denominator: total reviewed (approved + rejected) in the month
      accuracy_denominator_cte AS (
        SELECT ataa.analyst_id,
               count(*) FILTER (WHERE r.review_status = 'Approved'
                                    AND r.reviewed_at >= $1::timestamptz
                                    AND r.reviewed_at < $2::timestamptz)::int AS approved_cnt,
               count(DISTINCT rej.assignment_id)::int AS rejected_cnt
        FROM ard_test_assignments ata
        JOIN ard_test_assignment_analysts ataa ON ataa.assignment_id = ata.id
        LEFT JOIN ard_assignment_results r ON r.assignment_id = ata.id
        LEFT JOIN (
          SELECT DISTINCT ath.assignment_id
          FROM ard_test_assignment_history ath
          WHERE ath.action = 'RESULT_REJECTED'
            AND ath.changed_at >= $1::timestamptz
            AND ath.changed_at < $2::timestamptz
        ) rej ON rej.assignment_id = ata.id
        WHERE ata.assigned_at >= $1::timestamptz
          AND ata.assigned_at < $2::timestamptz
          AND ata.status <> 'Cancelled'
        GROUP BY ataa.analyst_id
      ),
      -- Open/overdue at month end: assignments where employee is analyst, assigned before/at month end, not completed/cancelled
      open_at_end_cte AS (
        SELECT ataa.analyst_id,
               count(*)::int AS open_cnt,
               count(*) FILTER (WHERE ata.due_date IS NOT NULL
                                    AND (ata.due_date AT TIME ZONE 'Asia/Kolkata') < $2::date
                                    AND ata.status NOT IN ('Completed', 'Cancelled'))::int AS overdue_cnt
        FROM ard_test_assignments ata
        JOIN ard_test_assignment_analysts ataa ON ataa.assignment_id = ata.id
        WHERE ata.assigned_at < $2::timestamptz
          AND ata.status NOT IN ('Completed', 'Cancelled')
        GROUP BY ataa.analyst_id
      )
      SELECT
        e.employee_id,
        e.employee_name,
        COALESCE(tc.cnt, 0)::text AS trfs_created,
        COALESCE(tw.cnt, 0)::text AS trfs_worked_on,
        COALESCE(tcomp.cnt, 0)::text AS trfs_completed,
        COALESCE(a.assigned_cnt, 0)::text AS tests_assigned,
        COALESCE(a.submitted_cnt, 0)::text AS tests_submitted,
        COALESCE(a.approved_cnt, 0)::text AS tests_approved,
        COALESCE(rj.cnt, 0)::text AS tests_rejected,
        COALESCE(rt.cnt, 0)::text AS tests_retests,
        COALESCE(o.open_cnt, 0)::text AS tests_open_at_month_end,
        COALESCE(o.overdue_cnt, 0)::text AS tests_overdue_at_month_end,
        -- Accuracy: approved / (approved + rejected) for results reviewed in the month
        CASE
          WHEN ad.approved_cnt + ad.rejected_cnt = 0 THEN NULL
          ELSE round(100.0 * ad.approved_cnt / (ad.approved_cnt + ad.rejected_cnt), 1)
        END::text AS accuracy_pct,
        -- First-time-right: approved without earlier rejection / total approved in the month
        CASE
          WHEN fd.cnt = 0 THEN NULL
          ELSE round(100.0 * COALESCE(fn.cnt, 0) / fd.cnt, 1)
        END::text AS first_time_right_pct,
        COALESCE(a.outcome_pass, 0)::text AS outcome_pass,
        COALESCE(a.outcome_fail, 0)::text AS outcome_fail,
        COALESCE(a.outcome_na, 0)::text AS outcome_na,
        a.avg_turnaround::text AS avg_turnaround_days
      FROM base_employees e
      LEFT JOIN trfs_created_cte tc ON tc.analyst_id = e.employee_id
      LEFT JOIN trfs_worked_cte tw ON tw.analyst_id = e.employee_id
      LEFT JOIN trfs_completed_cte tcomp ON tcomp.analyst_id = e.employee_id
      LEFT JOIN assignments_cte a ON a.analyst_id = e.employee_id
      LEFT JOIN rejections_cte rj ON rj.analyst_id = e.employee_id
      LEFT JOIN retests_cte rt ON rt.analyst_id = e.employee_id
      LEFT JOIN ftr_numerator_cte fn ON fn.analyst_id = e.employee_id
      LEFT JOIN ftr_denominator_cte fd ON fd.analyst_id = e.employee_id
      LEFT JOIN accuracy_denominator_cte ad ON ad.analyst_id = e.employee_id
      LEFT JOIN open_at_end_cte o ON o.analyst_id = e.employee_id
      ORDER BY e.employee_name ASC
    `, monthParams);

    const employeeRows: MonthlyEmployeeRow[] = result.rows.map((row) => ({
      employeeId: row.employee_id,
      employeeName: row.employee_name,
      trfsCreated: Number(row.trfs_created),
      trfsWorkedOn: Number(row.trfs_worked_on),
      trfsCompleted: Number(row.trfs_completed),
      testsAssigned: Number(row.tests_assigned),
      testsSubmitted: Number(row.tests_submitted),
      testsApproved: Number(row.tests_approved),
      testsRejected: Number(row.tests_rejected),
      testsRetests: Number(row.tests_retests),
      testsOpenAtMonthEnd: Number(row.tests_open_at_month_end),
      testsOverdueAtMonthEnd: Number(row.tests_overdue_at_month_end),
      accuracyPct: row.accuracy_pct !== null ? Number(row.accuracy_pct) : null,
      firstTimeRightPct: row.first_time_right_pct !== null ? Number(row.first_time_right_pct) : null,
      outcomePass: Number(row.outcome_pass),
      outcomeFail: Number(row.outcome_fail),
      outcomeNotSpecified: 0, // ARD results don't have "Not Specified" - outcome is stored as Pass/Fail/NA
      outcomeNa: Number(row.outcome_na),
      avgTurnaroundDays: row.avg_turnaround_days !== null ? Number(row.avg_turnaround_days) : null,
    }));

    // Compute team totals (only for canViewAll)
    let teamTotals: MonthlyTeamTotals | null = null;
    if (canViewAll && employees.length > 0) {
      const sum = (field: keyof MonthlyEmployeeRow) =>
        employeeRows.reduce((acc, r) => acc + (typeof r[field] === 'number' ? (r[field] as number) : 0), 0);

      const totalApproved = sum('testsApproved');
      const totalRejected = sum('testsRejected');
      const totalApprovedForFTR = employeeRows.reduce((acc, r) => {
        const approved = r.testsApproved;
        const ftrPct = r.firstTimeRightPct;
        const ftrCount = ftrPct !== null && approved > 0 ? Math.round(approved * ftrPct / 100) : 0;
        return acc + ftrCount;
      }, 0);
      const totalSubmitted = sum('testsSubmitted');

      const rowsWithTurnaround = employeeRows.filter(r => r.avgTurnaroundDays !== null);
      const avgTurnaround = rowsWithTurnaround.length > 0
        ? rowsWithTurnaround.reduce((acc, r) => acc + (r.avgTurnaroundDays as number), 0) / rowsWithTurnaround.length
        : null;

      teamTotals = {
        trfsCreated: sum('trfsCreated'),
        trfsWorkedOn: sum('trfsWorkedOn'),
        trfsCompleted: sum('trfsCompleted'),
        testsAssigned: sum('testsAssigned'),
        testsSubmitted: totalSubmitted,
        testsApproved: totalApproved,
        testsRejected: totalRejected,
        testsRetests: sum('testsRetests'),
        testsOpenAtMonthEnd: sum('testsOpenAtMonthEnd'),
        testsOverdueAtMonthEnd: sum('testsOverdueAtMonthEnd'),
        accuracyPct: totalApproved + totalRejected === 0 ? null : Math.round(1000 * totalApproved / (totalApproved + totalRejected)) / 10,
        firstTimeRightPct: totalApproved === 0 ? null : Math.round(1000 * totalApprovedForFTR / totalApproved) / 10,
        outcomePass: sum('outcomePass'),
        outcomeFail: sum('outcomeFail'),
        outcomeNotSpecified: sum('outcomeNotSpecified'),
        outcomeNa: sum('outcomeNa'),
        avgTurnaroundDays: avgTurnaround !== null ? Math.round(avgTurnaround * 100) / 100 : null,
      };
    }

    const payload: MonthlyDashboardPayload = {
      month: targetMonth,
      monthEnded,
      scope: canViewAll ? 'all' : 'own',
      employees: employeeRows,
      teamTotals,
      generatedAt: new Date().toISOString(),
    };

    res.json({ ok: true, data: payload });
  } catch (err) {
    next(err);
  }
});

/** `2026-03` becomes `Mar 2026`, so the chart axis needs no date library. */
function monthLabel(month: string): string {
  const [year, m] = month.split('-');
  const names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${names[Number(m) - 1] ?? m} ${year}`;
}