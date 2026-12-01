import type { ArdWorkflowStatus, CoaStatus } from './core.js';
import type { ArdTestAssignmentStatus } from './trf.js';

/**
 * Dashboard figures are counted in SQL on the server. Nothing here is derived by
 * the client, so a card can never disagree with the list it links to.
 */

/** Designations excluded from monthly performance ranking and Employee of the Month. */
export const EXCLUDED_DESIGNATIONS = ['COO', 'GM', 'AGM', 'Assistant Manager', 'Manager'] as const;

/** Minimum reviewed results (approved + rejected) in a month to be eligible for ranking. */
export const MIN_REVIEWED_FOR_RANK = 3;

export interface StatusSlice<T extends string> {
  status: T;
  count: number;
}

/** Monthly performance metrics for one employee in one month. */
export interface MonthlyEmployeeRow {
  employeeId: number;
  employeeName: string;
  designation: string;
  department: string;
  /** TRFs created by the employee in the month. */
  trfsCreated: number;
  /** TRFs where the employee ran at least one test in the month. */
  trfsWorkedOn: number;
  /** TRFs locked (finally approved) in the month that the employee worked on. */
  trfsCompleted: number;
  /** Tests assigned to the employee in the month. */
  testsAssigned: number;
  /** Tests submitted by the employee in the month. */
  testsSubmitted: number;
  /** Tests approved (AGM review) in the month. */
  testsApproved: number;
  /** Tests rejected (AGM review) in the month. Counts from history, not current status. */
  testsRejected: number;
  /** Tests that were rejected and later resubmitted (retests required) in the month. */
  testsRetests: number;
  /** Tests still open (not Completed/Cancelled) at month end. */
  testsOpenAtMonthEnd: number;
  /** Tests overdue at month end. */
  testsOverdueAtMonthEnd: number;
  /** Accuracy: approved / (approved + rejected) for results reviewed in the month. */
  accuracyPct: number | null;
  /** First-time-right: results approved without an earlier rejection / results submitted. */
  firstTimeRightPct: number | null;
  /** Result outcomes: Pass count. */
  outcomePass: number;
  /** Result outcomes: Fail count. */
  outcomeFail: number;
  /** Result outcomes: Not Specified count. */
  outcomeNotSpecified: number;
  /** Result outcomes: NA count. */
  outcomeNa: number;
  /** Average turnaround: assignment to submission, in days. */
  avgTurnaroundDays: number | null;
  /** Rank among eligible employees (1 = best). Null if not eligible (fewer than MIN_REVIEWED_FOR_RANK reviewed results). */
  rank: number | null;
  /** Total number of employees ranked this month (for "Rank X of Y" display). */
  totalRanked: number | null;
}

/** Totals row for the team (sum across all employees). */
export interface MonthlyTeamTotals {
  trfsCreated: number;
  trfsWorkedOn: number;
  trfsCompleted: number;
  testsAssigned: number;
  testsSubmitted: number;
  testsApproved: number;
  testsRejected: number;
  testsRetests: number;
  testsOpenAtMonthEnd: number;
  testsOverdueAtMonthEnd: number;
  accuracyPct: number | null;
  firstTimeRightPct: number | null;
  outcomePass: number;
  outcomeFail: number;
  outcomeNotSpecified: number;
  outcomeNa: number;
  avgTurnaroundDays: number | null;
}

/** Payload for the monthly performance endpoint. */
export interface MonthlyDashboardPayload {
  /** The month in YYYY-MM format. */
  month: string;
  /** True once the month has ended (server date > month last day 23:59). */
  monthEnded: boolean;
  /** Scope of the data: 'all' for AGM/Manager/Admin, 'own' for Analyst/Viewer/Formulation. */
  scope: 'all' | 'own';
  /** Per-employee rows (one per active employee when scope=all, or just the current employee). */
  employees: MonthlyEmployeeRow[];
  /** Team totals row (only when scope=all). */
  teamTotals: MonthlyTeamTotals | null;
  generatedAt: string;
}

export type MonthlyDashboardResult =
  | { ok: true; data: MonthlyDashboardPayload }
  | { ok: false; message: string };

/** The headline numbers across the top of the dashboard. */
export interface DashboardTotals {
  trfTotal: number;
  /** TRFs whose ARD Final Status (workflow_status) is Completed. */
  trfCompleted: number;
  /** Due date passed and the ARD Final Status is not terminal. Computed, never stored. */
  trfOverdue: number;
  /** ARD test assignments that are not finished, across every analyst. */
  analysisOpenTests: number;
  /** ARD test assignments past their due date and still open. */
  analysisDelayedTests: number;
  /** Certificates drafted but not yet issued (always 0 while SHOW_COA is false). */
  coaAwaitingIssue: number;
  coaIssued: number;
}

export interface MonthlyPoint {
  /** `YYYY-MM`, always twelve entries, oldest first, months with no TRFs included. */
  month: string;
  label: string;
  count: number;
}

/**
 * One analyst's ARD results for the chart. The chart draws the five open-work
 * series (assigned, inProgress, delayed, passed, failed); submitted/approved/
 * rejected are carried for the payload and tests. Passed and failed count only
 * results the AGM approved.
 */
export interface AnalystResultRow {
  employeeId: number;
  employeeName: string;
  assigned: number;
  inProgress: number;
  submitted: number;
  approved: number;
  rejected: number;
  /** Approved result whose Outcome is Pass. */
  passed: number;
  /** Approved result whose Outcome is Fail. */
  failed: number;
  /** Due date passed and the test is still open. */
  delayed: number;
}

/**
 * One employee's TRF completion, for the "completed by employee" breakdown.
 * `total` is the distinct non-cancelled TRFs the analyst is assigned to (through
 * ard_test_assignment_analysts); `completed` is those whose ARD Final Status is
 * Completed.
 */
export interface TrfEmployeeRow {
  employeeId: number;
  employeeName: string;
  completed: number;
  total: number;
}

export interface DashboardPayload {
  /** What the numbers actually mean for this role, so the UI can label them honestly. */
  scope: 'all' | 'own';
  totals: DashboardTotals;
  /** ARD Final Status mix (workflow_status), the same stages the pipeline shows. */
  trfStatus: StatusSlice<ArdWorkflowStatus>[];
  /** ARD test-assignment status mix. */
  analysisStatus: StatusSlice<ArdTestAssignmentStatus>[];
  /** Certificate mix; empty while SHOW_COA is false. */
  coaStatus: StatusSlice<CoaStatus>[];
  /** When false the client hides the Certificates card, panel and COA stage. */
  showCoa: boolean;
  monthlyTrfs: MonthlyPoint[];
  workload: AnalystResultRow[];
  trfByEmployee: TrfEmployeeRow[];
  generatedAt: string;
}

export type DashboardResult =
  | { ok: true; data: DashboardPayload }
  | { ok: false; message: string };

/** Cards that read as an actionable list rather than a number with no way in. */
export interface DashboardCard {
  label: string;
  total: number;
  tone: 'neutral' | 'info' | 'warn' | 'danger' | 'ok';
  /** Where the card links to. Overridden or hidden when the role may not see it. */
  to?: string;
  hint?: string;
}

/** Employee of the Month payload. */
export interface EmployeeOfMonth {
  /** Month in YYYY-MM format. */
  month: string;
  /** Employee name at the time of decision. */
  employeeName: string;
  /** Employee designation at the time of decision. */
  designation: string;
  /** Employee department at the time of decision. */
  department: string;
  /** True if the month is still running (provisional), false if final. */
  provisional: boolean;
  /** True if no employee was eligible this month. */
  noEligibleEmployee: boolean;
}

export type EmployeeOfMonthResult =
  | { ok: true; data: EmployeeOfMonth }
  | { ok: false; message: string };