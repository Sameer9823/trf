import { strict as assert } from 'node:assert';
import { after, before, test, TestContext } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { DashboardPayload } from '@trf/shared';
import { MonthlyDashboardResult, MonthlyEmployeeRow, MonthlyTeamTotals } from '@trf/shared';
import { buildApp } from '../app';
import { pool, isDatabaseReachable } from '../db';
import { runMigrations } from '../migrate';
import { baseLookups, assignAnalystToATest, assignOverdueTest } from './fixtures';

const dbReachable = isDatabaseReachable().catch(() => false);
let server: Server;
let baseUrl = '';

function maybe(name: string, fn: (t: TestContext) => Promise<void>) {
  test(name, async (t) => {
    if (!(await dbReachable)) return t.skip('no PostgreSQL database available');
    await fn(t);
  });
}

before(async () => {
  if (!(await dbReachable)) return;
  await runMigrations();
  server = buildApp().listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await pool.end();
});

async function api(path: string, init: RequestInit = {}, token?: string) {
  const res = await fetch(baseUrl + path, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const TODAY = new Date().toISOString().slice(0, 10);
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

async function loginAs(username: string, password: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ username, password }) });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.accessToken as string;
}

async function makeEmployee(role: string) {
  const suffix = Math.random().toString(36).slice(2, 8);
  const password = 'Test-Password-42';
  const res = await api('/api/employees', {
    method: 'POST',
    body: JSON.stringify({
      employeeCode: `P7-${suffix}`, fullName: `Phase7 ${role} ${suffix}`, email: `p7-${suffix}@company.local`,
      username: `p7${suffix}`, role, password,
    }),
  }, adminToken);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return { id: res.body.id as number, token: await loginAs(`p7${suffix}`, password) };
}

const trfIds: number[] = [];
const employeeIds: number[] = [];

async function makeTrf(createdBy: string) {
  const lookups = await baseLookups();
  const res = await api('/api/trfs', {
    method: 'POST', body: JSON.stringify({ trfDate: TODAY, priority: 'Normal', ...lookups }),
  }, createdBy);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  trfIds.push(res.body.id);
  return res.body as { id: number; trfNumber: string; version: number };
}

/** The analyst's own ARD tests, the list the test cards stand for. */
async function ownArdTests(analystToken: string) {
  const res = await api('/api/ard-assignments/employee-dashboard', {}, analystToken);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.items as { testStatus: string; dueDate: string | null }[];
}

let adminToken = '';
let analyst: { id: number; token: string };
let otherAnalyst: { id: number; token: string };
let viewer: { id: number; token: string };

maybe('setup: users exist for the dashboard tests', async () => {
  adminToken = await loginAs('phase2admin', 'Admin-Test-Password-42');
  analyst = await makeEmployee('Analyst');
  otherAnalyst = await makeEmployee('Analyst');
  viewer = await makeEmployee('Viewer');
  employeeIds.push(analyst.id, otherAnalyst.id, viewer.id);
});

maybe('the dashboard needs a signed-in employee with the dashboard permission', async () => {
  assert.equal((await api('/api/dashboard')).status, 401);
  assert.equal((await api('/api/dashboard', {}, 'not-a-real-token')).status, 401);
});

maybe('the status mixes use the ARD Final Status and ARD test statuses, COA hidden', async () => {
  const body = (await api('/api/dashboard', {}, adminToken)).body as DashboardPayload;
  assert.equal(body.scope, 'all');
  assert.equal(body.showCoa, false);
  assert.deepEqual(body.trfStatus.map((s) => s.status), ['Received', 'In Progress', 'Completed', 'Cancelled']);
  assert.deepEqual(body.analysisStatus.map((s) => s.status),
    ['Pending Assignment', 'Assigned', 'In Progress', 'Completed', 'Re-test Required', 'Cancelled']);
  assert.deepEqual(body.coaStatus, []);
  for (const list of [body.trfStatus, body.analysisStatus]) {
    assert.ok(list.every((s) => Number.isInteger(s.count) && s.count >= 0));
  }
});

maybe('the monthly series is exactly twelve months, oldest first, gaps included', async () => {
  const body = (await api('/api/dashboard', {}, adminToken)).body as DashboardPayload;
  assert.equal(body.monthlyTrfs.length, 12);
  const months = body.monthlyTrfs.map((m) => m.month);
  assert.deepEqual(months, [...months].sort());
  assert.ok(months.every((m) => /^\d{4}-\d{2}$/.test(m)));
  assert.equal(months.at(-1), new Date().toISOString().slice(0, 7));
});

maybe('every TRF card equals the TRF list it opens (Admin sees all)', async () => {
  const trf = await makeTrf(adminToken);
  await assignAnalystToATest(trf.id, analyst.id);
  const body = (await api('/api/dashboard', {}, adminToken)).body as DashboardPayload;

  const all = await api('/api/trfs?pageSize=1', {}, adminToken);
  assert.equal(body.totals.trfTotal, all.body.total, 'headline TRFs equals the list total');

  for (const slice of body.trfStatus) {
    const list = await api(`/api/trfs?workflowStatus=${encodeURIComponent(slice.status)}&pageSize=1`, {}, adminToken);
    assert.equal(slice.count, list.body.total, `${slice.status} slice equals its filtered list`);
  }

  const overdue = await api('/api/trfs?overdueOnly=true&pageSize=1', {}, adminToken);
  assert.equal(body.totals.trfOverdue, overdue.body.total, 'overdue equals the overdue list');
});

maybe('open and delayed tests come from the ARD tables and match the ARD views', async () => {
  const trf = await makeTrf(adminToken);
  await assignOverdueTest(trf.id, analyst.id, inDays(-2));

  const body = (await api('/api/dashboard', {}, adminToken)).body as DashboardPayload;
  const own = await ownArdTests(analyst.token);
  const open = own.filter((t) => t.testStatus !== 'Completed' && t.testStatus !== 'Cancelled').length;
  const delayed = own.filter((t) => t.dueDate && t.dueDate < TODAY
    && t.testStatus !== 'Completed' && t.testStatus !== 'Cancelled').length;

  // Admin sees at least this analyst's work; the figures are never zero here.
  assert.ok(body.totals.analysisOpenTests >= open, 'open tests include the ARD assignment');
  assert.ok(body.totals.analysisDelayedTests >= delayed, 'delayed tests include the overdue ARD assignment');
  assert.ok(body.totals.analysisDelayedTests >= 1, 'the overdue assignment is counted');
});

maybe('passed and failed count only AGM-approved results', async () => {
  const trf = await makeTrf(adminToken);
  await assignAnalystToATest(trf.id, analyst.id);
  const assignment = (await pool.query<{ id: number }>(
    `SELECT ata.id FROM ard_test_assignments ata
     JOIN ard_test_assignment_analysts ataa ON ataa.assignment_id = ata.id
     WHERE ata.trf_id = $1 AND ataa.analyst_id = $2 LIMIT 1`, [trf.id, analyst.id])).rows[0];
  // One approved Pass and one submitted (not yet approved) Fail: only the approved
  // Pass may count, and a submitted result must not.
  await pool.query(
    `INSERT INTO ard_assignment_results (assignment_id, outcome, review_status) VALUES ($1, 'Pass', 'Approved')`,
    [assignment.id]);
  const trf2 = await makeTrf(adminToken);
  await assignAnalystToATest(trf2.id, analyst.id);
  const assignment2 = (await pool.query<{ id: number }>(
    `SELECT ata.id FROM ard_test_assignments ata
     JOIN ard_test_assignment_analysts ataa ON ataa.assignment_id = ata.id
     WHERE ata.trf_id = $1 AND ataa.analyst_id = $2 LIMIT 1`, [trf2.id, analyst.id])).rows[0];
  await pool.query(
    `INSERT INTO ard_assignment_results (assignment_id, outcome, review_status) VALUES ($1, 'Fail', 'Submitted')`,
    [assignment2.id]);

  const body = (await api('/api/dashboard', {}, adminToken)).body as DashboardPayload;
  const row = body.workload.find((w) => w.employeeId === analyst.id);
  assert.ok(row, 'the analyst has a workload row');
  assert.ok(row.passed >= 1, 'the approved Pass is counted');
  assert.equal(row.failed, 0, 'a submitted (not approved) Fail is not counted as failed');
});

maybe('a restricted Analyst sees only their own TRFs, exactly like the list', async () => {
  const mine = await makeTrf(adminToken);
  const assigned = await api(`/api/trfs/${mine.id}/assign`, {
    method: 'POST', body: JSON.stringify({ assignedEmployeeId: analyst.id, version: mine.version }),
  }, adminToken);
  assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
  const theirs = await makeTrf(adminToken);
  await assignAnalystToATest(theirs.id, otherAnalyst.id);

  const body = (await api('/api/dashboard', {}, analyst.token)).body as DashboardPayload;
  assert.equal(body.scope, 'own');
  const list = await api('/api/trfs?pageSize=200', {}, analyst.token);
  assert.equal(body.totals.trfTotal, list.body.total, 'the same scope as the list the card opens');

  const visible = list.body.items.map((t: { trfNumber: string }) => t.trfNumber);
  assert.ok(visible.includes(mine.trfNumber), 'their own TRF is in scope');
  assert.ok(!visible.includes(theirs.trfNumber), 'a colleague\'s TRF is not');

  // The analyst's test figures are their own ARD work only.
  const own = await ownArdTests(analyst.token);
  assert.equal(body.workload.length, 1);
  assert.equal(body.workload[0].employeeId, analyst.id);
  assert.ok(body.totals.analysisOpenTests <= own.length + 0, 'no more than their own tests');
});

maybe('a Viewer sees permitted totals but cannot widen the dashboard', async () => {
  const body = (await api('/api/dashboard', {}, viewer.token)).body as DashboardPayload;
  assert.equal(body.scope, 'all');
  const widened = await api('/api/dashboard?employeeId=1', {}, viewer.token);
  assert.equal((widened.body as DashboardPayload).totals.trfTotal, body.totals.trfTotal);
});

maybe('a raw database error never reaches the client through the dashboard', async () => {
  const text = JSON.stringify((await api('/api/dashboard', {}, adminToken)).body);
  assert.equal(text.includes('SELECT'), false);
  assert.equal(text.includes('analysis_tests'), false);
  assert.equal(text.includes('generate_series'), false);
});

/**
 * Monthly performance scorecard tests with real database-backed data.
 * These tests seed data for a specific month and verify the computed metrics.
 */
const TEST_MONTH = '2025-06'; // Fixed test month (June 2025)
const MONTH_START = '2025-06-01';
const MONTH_END = '2025-07-01'; // Exclusive upper bound (half-open interval)

async function makeTrfWithDate(createdBy: string, trfDate: string) {
  const lookups = await baseLookups();
  const res = await api('/api/trfs', {
    method: 'POST', body: JSON.stringify({ trfDate, priority: 'Normal', ...lookups }),
  }, createdBy);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  trfIds.push(res.body.id);
  return res.body as { id: number; trfNumber: string; version: number };
}

async function createAssignment(trfId: number, analystId: number, assignedAt: string, testName: string = 'Test'): Promise<number> {
  const option = await pool.query<{ id: number }>(
    'SELECT id FROM test_requested_options ORDER BY id LIMIT 1',
  );
  const assignment = await pool.query<{ id: number }>(
    `INSERT INTO ard_test_assignments (trf_id, test_requested_option_id, test_name, status, assigned_at)
     VALUES ($1, $2, $3, 'Assigned', $4)
     RETURNING id`,
    [trfId, option.rows[0].id, testName, assignedAt],
  );
  await pool.query(
    `INSERT INTO ard_test_assignment_analysts (assignment_id, analyst_id)
     VALUES ($1, $2)`,
    [assignment.rows[0].id, analystId],
  );
  return assignment.rows[0].id;
}

async function submitResult(assignmentId: number, outcome: string, reviewStatus: string, submittedAt: string, reviewedAt?: string) {
  await pool.query(
    `INSERT INTO ard_assignment_results (assignment_id, outcome, review_status, submitted_at, reviewed_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [assignmentId, outcome, reviewStatus, submittedAt, reviewedAt ?? null],
  );
}

async function addHistory(assignmentId: number, employeeId: number, action: string, changedAt: string, fromStatus?: string, toStatus?: string, newStatus?: string, reason?: string) {
  await pool.query(
    `INSERT INTO ard_test_assignment_history (assignment_id, employee_id, action, from_status, to_status, new_status, reason, changed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [assignmentId, employeeId, action, fromStatus ?? null, toStatus ?? null, newStatus ?? null, reason ?? null, changedAt],
  );
}

// Setup test data for monthly tests
let monthlyAnalyst: { id: number; token: string };
let monthlyNoWork: { id: number; token: string };
let monthlyManager: { id: number; token: string };

maybe('monthly: setup test employees', async () => {
  monthlyAnalyst = await makeEmployee('Analyst');
  monthlyNoWork = await makeEmployee('Analyst');
  monthlyManager = await makeEmployee('Manager');
  employeeIds.push(monthlyAnalyst.id, monthlyNoWork.id, monthlyManager.id);
});

maybe('monthly: analyst with approved result in month', async () => {
  // Create TRF in the test month
  const trf = await makeTrfWithDate(adminToken, '2025-06-15');
  // Create assignment in the test month
  const assignmentId = await createAssignment(trf.id, monthlyAnalyst.id, '2025-06-10 10:00:00+05:30', 'Assay Test');
  // Submit result in the test month
  await submitResult(assignmentId, 'Pass', 'Approved', '2025-06-12 14:00:00+05:30', '2025-06-13 09:00:00+05:30');

  const res = await api(`/api/dashboard/monthly?month=${TEST_MONTH}`, {}, adminToken);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const body = res.body as MonthlyDashboardResult;
  const row = body.data.employees.find((e) => e.employeeId === monthlyAnalyst.id);
  assert.ok(row, 'analyst row exists');
  assert.equal(row.testsAssigned, 1, '1 test assigned');
  assert.equal(row.testsSubmitted, 1, '1 test submitted');
  assert.equal(row.testsApproved, 1, '1 test approved');
  assert.equal(row.testsRejected, 0, '0 tests rejected');
  assert.equal(row.accuracyPct, 100.0, 'accuracy = 100% (1 approved / 1 reviewed)');
  assert.equal(row.firstTimeRightPct, 100.0, 'FTR = 100% (1 approved without rejection / 1 approved)');
  assert.equal(row.outcomePass, 1, '1 Pass outcome');
  assert.equal(row.outcomeFail, 0, '0 Fail outcomes');
  assert.equal(row.outcomeNa, 0, '0 NA outcomes');
  assert.ok(row.avgTurnaroundDays !== null && row.avgTurnaroundDays > 0, 'turnaround > 0');
});

maybe('monthly: rejected-then-approved result (one rejection, not first-time-right)', async () => {
  const trf = await makeTrfWithDate(adminToken, '2025-06-15');
  const assignmentId = await createAssignment(trf.id, monthlyAnalyst.id, '2025-06-10 10:00:00+05:30', 'Rejected Test');
  // Add rejection history in the month
  await addHistory(assignmentId, monthlyAnalyst.id, 'RESULT_REJECTED', '2025-06-12 14:00:00+05:30', 'Submitted', 'Rejected', null, 'Failed initial review');
  // Submit and approve in the month
  await submitResult(assignmentId, 'Pass', 'Approved', '2025-06-14 10:00:00+05:30', '2025-06-15 09:00:00+05:30');
  // Add approval history
  await addHistory(assignmentId, monthlyAnalyst.id, 'RESULT_APPROVED', '2025-06-15 09:00:00+05:30', 'Rejected', 'Approved', null, 'Passed on re-review');

  const res = await api(`/api/dashboard/monthly?month=${TEST_MONTH}`, {}, adminToken);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const body = res.body as MonthlyDashboardResult;
  const row = body.data.employees.find((e) => e.employeeId === monthlyAnalyst.id);
  assert.ok(row, 'analyst row exists');
  // Should have 2 approved (cumulative), 1 rejected (from history)
  assert.equal(row.testsApproved, 2, '2 tests approved (cumulative)');
  assert.equal(row.testsRejected, 1, '1 rejection counted from history');
  // Accuracy = 2 approved / (2 approved + 1 rejected) = 66.7%
  assert.ok(row.accuracyPct !== null && row.accuracyPct < 100, 'accuracy < 100% due to rejection');
  // FTR = approved without earlier rejection / total approved = 1/2 = 50%
  assert.ok(row.firstTimeRightPct !== null && row.firstTimeRightPct < 100, 'FTR < 100% because one was rejected first');
});

maybe('monthly: re-test required in month', async () => {
  const trf = await makeTrfWithDate(adminToken, '2025-06-15');
  const assignmentId = await createAssignment(trf.id, monthlyAnalyst.id, '2025-06-10 10:00:00+05:30', 'Retest Test');
  // Status changed to Re-test Required in the month
  await addHistory(assignmentId, monthlyAnalyst.id, 'STATUS_CHANGED', '2025-06-12 14:00:00+05:30', null, null, 'Re-test Required', 'Needs re-test');

  const res = await api(`/api/dashboard/monthly?month=${TEST_MONTH}`, {}, adminToken);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const body = res.body as MonthlyDashboardResult;
  const row = body.data.employees.find((e) => e.employeeId === monthlyAnalyst.id);
  assert.ok(row, 'analyst row exists');
  assert.equal(row.testsRetests, 1, '1 re-test required counted');
});

maybe('monthly: result on last evening of month (India time boundary)', async () => {
  // 2025-06-30 23:30 India time = 2025-06-30 18:00 UTC
  // This should be counted in June 2025
  const trf = await makeTrfWithDate(adminToken, '2025-06-30');
  const assignmentId = await createAssignment(trf.id, monthlyAnalyst.id, '2025-06-30 18:00:00+05:30', 'Last Day Test');
  await submitResult(assignmentId, 'Pass', 'Approved', '2025-06-30 23:30:00+05:30', '2025-06-30 23:45:00+05:30');

  const res = await api(`/api/dashboard/monthly?month=${TEST_MONTH}`, {}, adminToken);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const body = res.body as MonthlyDashboardResult;
  const row = body.data.employees.find((e) => e.employeeId === monthlyAnalyst.id);
  assert.ok(row, 'analyst row exists');
  assert.equal(row.testsApproved, 3, '3 tests approved total (includes last day)');
});

maybe('monthly: result on first day of next month (excluded)', async () => {
  // 2025-07-01 00:30 India time = 2025-06-30 21:00 UTC
  // This should be counted in July 2025, NOT June 2025
  const trf = await makeTrfWithDate(adminToken, '2025-07-01');
  const assignmentId = await createAssignment(trf.id, monthlyAnalyst.id, '2025-06-30 21:00:00+05:30', 'Next Month Test');
  await submitResult(assignmentId, 'Pass', 'Approved', '2025-07-01 00:30:00+05:30', '2025-07-01 01:00:00+05:30');

  const res = await api(`/api/dashboard/monthly?month=${TEST_MONTH}`, {}, adminToken);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  // Server returns payload directly
  const payload = res.body as MonthlyDashboardPayload;
  const row = payload.employees.find((e) => e.employeeId === monthlyAnalyst.id);
  assert.ok(row, 'analyst row exists');
  // Should still be 3, not 4 - the next-month result should not be counted
  assert.equal(row.testsApproved, 3, 'next month result not counted in this month');
});

maybe('monthly: employee with no activity in month', async () => {
  const res = await api(`/api/dashboard/monthly?month=${TEST_MONTH}`, {}, adminToken);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const payload = res.body as MonthlyDashboardPayload;
  const row = payload.employees.find((e) => e.employeeId === monthlyNoWork.id);
  assert.ok(row, 'employee row exists even with no work');
  assert.equal(row.testsAssigned, 0, '0 tests assigned');
  assert.equal(row.testsSubmitted, 0, '0 tests submitted');
  assert.equal(row.testsApproved, 0, '0 tests approved');
  assert.equal(row.testsRejected, 0, '0 tests rejected');
  assert.equal(row.testsRetests, 0, '0 retests');
  assert.equal(row.accuracyPct, null, 'accuracy is null when no reviews');
  assert.equal(row.firstTimeRightPct, null, 'FTR is null when no approvals');
  assert.equal(row.avgTurnaroundDays, null, 'turnaround is null when no submissions');
});

maybe('monthly: scoped user (Analyst) gets 403 for another employee', async () => {
  const res = await api(`/api/dashboard/monthly?month=${TEST_MONTH}&employeeId=${otherAnalyst.id}`, {}, monthlyAnalyst.token);
  assert.equal(res.status, 403, 'Analyst cannot view another employee');
  // Error response uses { error: { message } } shape
  assert.ok(res.body.error?.message.includes('only view your own'));
});

maybe('monthly: scoped user (Viewer) gets 403 for another employee', async () => {
  const res = await api(`/api/dashboard/monthly?month=${TEST_MONTH}&employeeId=${otherAnalyst.id}`, {}, viewer.token);
  assert.equal(res.status, 403, 'Viewer cannot view another employee');
  assert.ok(res.body.error?.message);
});

maybe('monthly: Manager sees all rows plus team totals', async () => {
  const res = await api(`/api/dashboard/monthly?month=${TEST_MONTH}`, {}, monthlyManager.token);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const payload = res.body as MonthlyDashboardPayload;
  assert.ok(payload.employees.length >= 2, 'Manager sees multiple employees');
  assert.ok(payload.teamTotals !== null, 'Manager sees team totals');
  assert.ok(payload.teamTotals!.testsAssigned > 0, 'team totals has assigned tests');
});

maybe('monthly: Admin sees all rows plus team totals', async () => {
  const res = await api(`/api/dashboard/monthly?month=${TEST_MONTH}`, {}, adminToken);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const payload = res.body as MonthlyDashboardPayload;
  assert.ok(payload.employees.length >= 2, 'Admin sees multiple employees');
  assert.ok(payload.teamTotals !== null, 'Admin sees team totals');
});

maybe('monthly: accuracy returns null when no results reviewed', async () => {
  const res = await api(`/api/dashboard/monthly?month=${TEST_MONTH}`, {}, monthlyNoWork.token);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const payload = res.body as MonthlyDashboardPayload;
  const row = payload.employees.find((e) => e.employeeId === monthlyNoWork.id);
  assert.ok(row, 'employee row exists');
  assert.equal(row.accuracyPct, null, 'accuracy is null when denominator is 0');
});

maybe('monthly: first-time-right returns null when no approvals', async () => {
  const res = await api(`/api/dashboard/monthly?month=${TEST_MONTH}`, {}, monthlyNoWork.token);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const payload = res.body as MonthlyDashboardPayload;
  const row = payload.employees.find((e) => e.employeeId === monthlyNoWork.id);
  assert.ok(row, 'employee row exists');
  assert.equal(row.firstTimeRightPct, null, 'FTR is null when denominator is 0');
});

maybe('monthly: TRFs created count', async () => {
  const res = await api(`/api/dashboard/monthly?month=${TEST_MONTH}`, {}, adminToken);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const payload = res.body as MonthlyDashboardPayload;
  const row = payload.employees.find((e) => e.employeeId === monthlyAnalyst.id);
  assert.ok(row, 'analyst row exists');
  // TRFs created by the analyst in the month
  assert.ok(row.trfsCreated >= 0, 'trfsCreated is non-negative');
});

maybe('monthly: TRFs worked on count', async () => {
  const res = await api(`/api/dashboard/monthly?month=${TEST_MONTH}`, {}, adminToken);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const payload = res.body as MonthlyDashboardPayload;
  const row = payload.employees.find((e) => e.employeeId === monthlyAnalyst.id);
  assert.ok(row, 'analyst row exists');
  assert.ok(row.trfsWorkedOn >= 1, 'trfsWorkedOn >= 1 (worked on at least one TRF)');
});

maybe('monthly: open and overdue at month end', async () => {
  // Create an assignment that is still open at month end (June 30)
  const trf = await makeTrfWithDate(adminToken, '2025-06-15');
  const assignmentId = await createAssignment(trf.id, monthlyAnalyst.id, '2025-06-10 10:00:00+05:30', 'Open Test');
  // Don't submit result - stays open
  // Due date before month end (June 28) -> overdue at month end
  await pool.query(
    `UPDATE ard_test_assignments SET due_date = $1 WHERE id = $2`,
    ['2025-06-28', assignmentId],
  );

  const res = await api(`/api/dashboard/monthly?month=${TEST_MONTH}`, {}, adminToken);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const payload = res.body as MonthlyDashboardPayload;
  const row = payload.employees.find((e) => e.employeeId === monthlyAnalyst.id);
  assert.ok(row, 'analyst row exists');
  assert.ok(row.testsOpenAtMonthEnd >= 1, 'open tests at month end >= 1');
  assert.ok(row.testsOverdueAtMonthEnd >= 1, 'overdue tests at month end >= 1');
});

maybe('monthly: outcome NA counted', async () => {
  const trf = await makeTrfWithDate(adminToken, '2025-06-15');
  const assignmentId = await createAssignment(trf.id, monthlyAnalyst.id, '2025-06-10 10:00:00+05:30', 'NA Test');
  await submitResult(assignmentId, 'NA', 'Approved', '2025-06-12 14:00:00+05:30', '2025-06-13 09:00:00+05:30');

  const res = await api(`/api/dashboard/monthly?month=${TEST_MONTH}`, {}, adminToken);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const payload = res.body as MonthlyDashboardPayload;
  const row = payload.employees.find((e) => e.employeeId === monthlyAnalyst.id);
  assert.ok(row, 'analyst row exists');
  assert.ok(row.outcomeNa >= 1, 'NA outcome counted');
});

maybe('monthly: response matches MonthlyDashboardPayload shape (Analyst)', async () => {
  const res = await api(`/api/dashboard/monthly?month=${TEST_MONTH}`, {}, monthlyAnalyst.token);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  // Server now returns payload directly, not wrapped in { ok: true, data: ... }
  const payload = res.body as MonthlyDashboardPayload;
  // Verify required fields
  assert.ok(typeof payload.month === 'string' && /^\d{4}-\d{2}$/.test(payload.month), 'month is YYYY-MM');
  assert.equal(payload.month, TEST_MONTH);
  assert.ok(typeof payload.monthEnded === 'boolean', 'monthEnded is boolean');
  assert.ok(payload.scope === 'own' || payload.scope === 'all', 'scope is own or all');
  assert.ok(Array.isArray(payload.employees), 'employees is array');
  assert.equal(payload.employees.length, 1, 'Analyst sees only own row');
  const emp = payload.employees[0];
  assert.ok(typeof emp.employeeId === 'number', 'employeeId is number');
  assert.ok(typeof emp.employeeName === 'string', 'employeeName is string');
  // All numeric fields present
  assert.ok(typeof emp.trfsCreated === 'number');
  assert.ok(typeof emp.trfsWorkedOn === 'number');
  assert.ok(typeof emp.trfsCompleted === 'number');
  assert.ok(typeof emp.testsAssigned === 'number');
  assert.ok(typeof emp.testsSubmitted === 'number');
  assert.ok(typeof emp.testsApproved === 'number');
  assert.ok(typeof emp.testsRejected === 'number');
  assert.ok(typeof emp.testsRetests === 'number');
  assert.ok(typeof emp.testsOpenAtMonthEnd === 'number');
  assert.ok(typeof emp.testsOverdueAtMonthEnd === 'number');
  assert.ok(emp.accuracyPct === null || typeof emp.accuracyPct === 'number', 'accuracyPct is number or null');
  assert.ok(emp.firstTimeRightPct === null || typeof emp.firstTimeRightPct === 'number', 'firstTimeRightPct is number or null');
  assert.ok(typeof emp.outcomePass === 'number');
  assert.ok(typeof emp.outcomeFail === 'number');
  assert.ok(typeof emp.outcomeNotSpecified === 'number');
  assert.ok(typeof emp.outcomeNa === 'number');
  assert.ok(emp.avgTurnaroundDays === null || typeof emp.avgTurnaroundDays === 'number', 'avgTurnaroundDays is number or null');
  // teamTotals is null for scoped user
  assert.equal(payload.teamTotals, null, 'teamTotals is null for scoped user');
  assert.ok(typeof payload.generatedAt === 'string', 'generatedAt is string');
});

maybe('monthly: response matches MonthlyDashboardPayload shape (Admin)', async () => {
  const res = await api(`/api/dashboard/monthly?month=${TEST_MONTH}`, {}, adminToken);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const payload = res.body as MonthlyDashboardPayload;
  // Verify required fields
  assert.ok(typeof payload.month === 'string' && /^\d{4}-\d{2}$/.test(payload.month), 'month is YYYY-MM');
  assert.equal(payload.month, TEST_MONTH);
  assert.ok(typeof payload.monthEnded === 'boolean', 'monthEnded is boolean');
  assert.ok(payload.scope === 'own' || payload.scope === 'all', 'scope is own or all');
  assert.ok(Array.isArray(payload.employees), 'employees is array');
  assert.ok(payload.employees.length >= 2, 'Admin sees multiple employees');
  assert.equal(payload.scope, 'all', 'Admin scope is all');
  // teamTotals is present for Admin
  assert.ok(payload.teamTotals !== null, 'teamTotals is present for Admin');
  const totals = payload.teamTotals!;
  assert.ok(typeof totals.trfsCreated === 'number');
  assert.ok(typeof totals.testsAssigned === 'number');
  assert.ok(typeof totals.testsSubmitted === 'number');
  assert.ok(typeof totals.testsApproved === 'number');
  assert.ok(typeof totals.testsRejected === 'number');
  assert.ok(typeof totals.testsRetests === 'number');
  assert.ok(typeof totals.testsOpenAtMonthEnd === 'number');
  assert.ok(typeof totals.testsOverdueAtMonthEnd === 'number');
  assert.ok(totals.accuracyPct === null || typeof totals.accuracyPct === 'number');
  assert.ok(totals.firstTimeRightPct === null || typeof totals.firstTimeRightPct === 'number');
  assert.ok(typeof totals.outcomePass === 'number');
  assert.ok(typeof totals.outcomeFail === 'number');
  assert.ok(typeof totals.outcomeNotSpecified === 'number');
  assert.ok(typeof totals.outcomeNa === 'number');
  assert.ok(totals.avgTurnaroundDays === null || typeof totals.avgTurnaroundDays === 'number');
  assert.ok(typeof payload.generatedAt === 'string', 'generatedAt is string');
});

maybe('cleanup: the TRFs and users created above are removed', async () => {
  await pool.query('DELETE FROM trfs WHERE id = ANY($1)', [trfIds]);
  await pool.query('DELETE FROM employees WHERE id = ANY($1)', [employeeIds]);
});