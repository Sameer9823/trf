import ExcelJS from 'exceljs';
import type { EmployeeProfile, ExportFilterSet, ExportScope, ExportSheetName } from '@trf/shared';
import { LIST_FIELD_ORDER, LIST_HIDDEN_FIELD_KEYS, listFieldLabel, bulletList, analystNameList, EXCLUDED_DESIGNATIONS } from '@trf/shared';
import { pool } from '../db.js';
import { writeAudit } from './audit.js';
import { OUTCOME_SQL } from './analysis-query.js';
import { OVERDUE_SQL } from './trf-query.js';
import { ARD_TAT_SQL } from './trf-query.js';
import { DELAYED_SQL } from './assignment-query.js';
import { today } from './dates.js';

/**
 * Every sheet here is a report for a human reader: readable column headings, real
 * date cells, a filter row and frozen headers. No database id, version number or
 * internal timestamp is ever written, because a reader would only wonder what it
 * means and an export must never be mistaken for a backup.
 */

const HEADER_FILL: ExcelJS.Fill = {
  type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F3B4D' },
};
const HEADER_FONT: Partial<ExcelJS.Font> = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
const BODY_FONT: Partial<ExcelJS.Font> = { size: 10 };
const DATE_FORMAT = 'dd-mm-yyyy';
const MOMENT_FORMAT = 'dd-mm-yyyy hh:mm:ss';

/**
 * The analysts actually assigned to the TRF's tests, matching the TRF list and
 * detail page. `trfs.ard_analyst_id` is often empty because analysts are chosen
 * per test, so reading only that column leaves "Analyst Name" blank.
 */
const ASSIGNED_ANALYST_NAMES_SQL = `(SELECT string_agg(DISTINCT ae.full_name, ', ')
   FROM ard_test_assignments ata
   JOIN ard_test_assignment_analysts ataa ON ataa.assignment_id = ata.id
   JOIN employees ae ON ae.id = ataa.analyst_id AND ae.is_active = TRUE
  WHERE ata.trf_id = t.id)`;

/** Status colours mirror the application's badges so a sheet reads like a screen. */
const STATUS_FILL: Record<string, string> = {
  New: 'FFEFF2F4', Assigned: 'FFE4EEF4', 'In Progress': 'FFD6E8F0',
  'Analysis Completed': 'FFD6E8F0', 'COA Pending': 'FFFCE9D4',
  Completed: 'FFDDEEE3', Issued: 'FFDDEEE3', Approved: 'FFFCE9D4',
  Draft: 'FFE4EEF4', 'Under Review': 'FFD6E8F0', Pending: 'FFEFF2F4',
  'Re-test Required': 'FFFCE9D4', Cancelled: 'FFEFF2F4',
  Pass: 'FFDDEEE3', Fail: 'FFF7DEDC', 'Not Specified': 'FFEFF2F4', 'Not Tested': 'FFEFF2F4',
   Delayed: 'FFFCE9D4', Yes: 'FFF7DEDC', No: 'FFDDEEE3',
   Rejected: 'FFF7DEDC',
   'Sample Received': 'FFE4EEF4', 'Under Analysis': 'FFD6E8F0',
   'Result Reported': 'FFDDEEE3', 'Retest Required': 'FFFCE9D4', 'On Hold': 'FFFCE9D4',
};

type Row = Record<string, unknown>;

/**
 * The TRF Master sheet writes one column per field of the TRF, in the order
 * the shared field list gives. The order is the order the form, the detail
 * page, the printable TRF and the list columns all use, so a reader sees the
 * same sequence everywhere.
 */
const TRF_MASTER_COLUMN: Record<string, { key: string; width?: number }> = {
  trfNumber: { key: 'trf_number', width: 18 },
  trfDate: { key: 'trf_date' },
  productName: { key: 'product_name', width: 26 },
  genericName: { key: 'generic_name', width: 26 },
  batchNumber: { key: 'batch_number', width: 18 },
  batchSize: { key: 'batch_size', width: 14 },
  customerName: { key: 'customer_name', width: 26 },
  dosageForm: { key: 'dosage_form', width: 16 },
  dosageFormOptions: { key: 'dosage_form_options', width: 24 },
  dosageFormOther: { key: 'dosage_form_other', width: 16 },
  manufacturingLocation: { key: 'manufacturing_location', width: 22 },
  labelClaim: { key: 'label_claim', width: 20 },
  packSize: { key: 'pack_size', width: 14 },
  packType: { key: 'pack_type', width: 14 },
  storageCondition: { key: 'storage_condition', width: 18 },
  storagePeriod: { key: 'storage_period', width: 16 },
  manufacturingDate: { key: 'manufacturing_date' },
  expiryDate: { key: 'expiry_date' },
  requestedAnalysis: { key: 'requested_analysis', width: 34 },
  specialInstructions: { key: 'special_instructions', width: 30 },
  analysisPurpose: { key: 'analysis_purpose', width: 24 },
  requiredCompletionDate: { key: 'required_completion_date' },
  sampleQuantity: { key: 'sample_quantity', width: 16 },
  sampleSubmittedByName: { key: 'sample_submitted_by_name', width: 24 },
  sampleReceivedByName: { key: 'sample_received_by_name', width: 24 },
  remarksStatus: { key: 'remarks_status', width: 16 },
  remarks: { key: 'remarks', width: 30 },
  signatureDate: { key: 'signature_date' },
  ardNumber: { key: 'ard_number', width: 18 },
  stage: { key: 'ard_stage', width: 20 },
  analystName: { key: 'analyst_name', width: 24 },
  analysisStartDate: { key: 'analysis_start_date' },
  reportingStatus: { key: 'reporting_status', width: 18 },
  coaStatus: { key: 'coa_status', width: 16 },
  ardRemarksStatus: { key: 'ard_remarks_status', width: 20 },
  ardRemarks: { key: 'ard_remarks', width: 30 },
  tat: { key: 'tat', width: 10 },
  workflowStatus: { key: 'workflow_status', width: 18 },
  sampleReceivedDate: { key: 'sample_received_date' },
};

/** The TRF Master columns in the shared field order, matching the TRF list. */
function trfMasterColumns(): { header: string; key: string; width?: number }[] {
  return LIST_FIELD_ORDER
    .filter((field) => !LIST_HIDDEN_FIELD_KEYS.includes(field.key))
    .map((field) => ({
      header: listFieldLabel(field),
      ...TRF_MASTER_COLUMN[field.key],
    }));
}

/**
 * Builds a WHERE clause and its bound values together. Parameters are numbered as
 * they are added, so a clause and its `$n` can never drift apart, and the cap
 * below is interpolated as a literal because it is a validated server constant
 * and not user input.
 */
class Clauses {
  private readonly parts: string[] = [];
  private readonly values: unknown[] = [];

  /**
   * `?` marks where a value goes. Every `?` in one fragment takes the same value,
   * which is why a clause like `(a = ? OR b = ?)` is written with one argument.
   */
  bind(sql: string, value: unknown): this {
    this.values.push(value);
    const n = this.values.length;
    this.parts.push(sql.replaceAll('?', `$${n}`));
    return this;
  }

  /** `col = value`, skipped when the value is absent. */
  eq(column: string, value: string | number | undefined | null): this {
    if (value === undefined || value === null || value === '') return this;
    return this.bind(`${column} = ?`, value);
  }

  /** Case-insensitive "contains" across several columns, as the lists search does. */
  contains(columns: string[], value: string): this {
    if (!value.trim()) return this;
    const pattern = `%${value.trim().toLowerCase()}%`;
    this.values.push(pattern);
    const n = this.values.length;
    this.parts.push(`(${columns.map((c) => `lower(COALESCE(${c}, '')) LIKE $${n}`).join(' OR ')})`);
    return this;
  }

  anyOf(column: string, csv: string): this {
    const values = csv.split(',').map((v) => v.trim()).filter(Boolean);
    if (values.length === 0) return this;
    this.values.push(values);
    this.parts.push(`${column} = ANY($${this.values.length})`);
    return this;
  }

  /** Turns a raw boolean expression into `(<expr>)` so it can join an AND chain. */
  flag(condition: boolean, sql: string): this {
    if (condition) this.parts.push(`(${sql})`);
    return this;
  }

  get where(): string {
    return this.parts.length ? `WHERE ${this.parts.join(' AND ')}` : '';
  }

  get params(): unknown[] {
    return this.values;
  }
}

/**
 * Writes one sheet: header row, then data. Column widths follow the header text,
 * so a sheet is readable without manual resizing.
 */
function addSheet(
  book: ExcelJS.Workbook,
  name: string,
  columns: { header: string; key: string; width?: number }[],
  rows: Row[],
  options: { statusKey?: string; momentKey?: string } = {},
): number {
  const sheet = book.addWorksheet(name, {
    views: [{ state: 'frozen', ySplit: 1 }],
    pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  });

  sheet.columns = columns.map((c) => ({
    header: c.header, key: c.key, width: c.width ?? Math.max(12, c.header.length + 4),
  }));

  const header = sheet.getRow(1);
  header.font = HEADER_FONT;
  header.fill = HEADER_FILL;
  header.alignment = { vertical: 'middle' };
  header.height = 20;

  for (const row of rows) sheet.addRow(row);

  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };

  const statusColumn = options.statusKey
    ? columns.findIndex((c) => c.key === options.statusKey) + 1
    : 0;
  const momentColumn = options.momentKey
    ? columns.findIndex((c) => c.key === options.momentKey) + 1
    : 0;

  for (let i = 2; i <= sheet.rowCount; i++) {
    const line = sheet.getRow(i);
    line.font = BODY_FONT;
    for (let c = 1; c <= columns.length; c++) {
      const cell = line.getCell(c);
      // A bulleted cell holds newlines, so it must wrap to show every item.
      const wrapped = typeof cell.value === 'string' && cell.value.includes('\n');
      cell.alignment = { vertical: 'top', ...(wrapped ? { wrapText: true } : {}) };
      if (cell.value instanceof Date) cell.numFmt = DATE_FORMAT;
      else if (typeof cell.value === 'number') cell.numFmt = '#,##0.####';
    }
    if (momentColumn > 0) line.getCell(momentColumn).numFmt = MOMENT_FORMAT;
    if (statusColumn > 0) {
      const status = String(line.getCell(statusColumn).value ?? '');
      const fill = STATUS_FILL[status];
      if (fill) line.getCell(statusColumn).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill } };
    }
  }

  return rows.length;
}

/**
 * A DATE column as a real date cell. ExcelJS turns a Date into an Excel serial
 * from its UTC clock (25569 + getTime()/86400000), so a local-midnight Date would
 * land on the previous day east of Greenwich. Rebuild the value as UTC midnight
 * of the same calendar day so the cell holds exactly that day.
 */
function asDate(value: unknown): Date | null {
  if (!value) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return new Date(Date.UTC(value.getFullYear(), value.getMonth(), value.getDate()));
  }
  const [year, month, day] = String(value).slice(0, 10).split('-').map(Number);
  if (!year || !month || !day) return null;
  return new Date(Date.UTC(year, month - 1, day));
}

const text = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));

/**
 * A multi-select value as a bulleted block. The TRF form keeps the chosen dosage
 * forms and tests in join tables, so the export reads those names and falls back
 * to the legacy text column only when no options are chosen. An "Other" entry is
 * added as one more bullet so every item is listed the same way.
 */
function bulletField(options: unknown, legacy: unknown, other: unknown): string | null {
  const names = Array.isArray(options) ? options.map((item) => text(item)) : [];
  const items = names.length > 0 ? names : [text(legacy)];
  const note = text(other);
  if (note) items.push(note);
  return bulletList(items) || null;
}

/**
 * Analyst names as bullets: the per-test analysts when present, otherwise the
 * single ARD analyst. `assigned_analyst_names` arrives comma-separated from SQL.
 */
function analystNames(value: unknown, fallback: unknown): string | null {
  const names = analystNameList(typeof value === 'string' ? value : null, text(fallback));
  return bulletList(names) || text(fallback);
}

/** A TIMESTAMPTZ keeps its time of day, unlike a DATE column. */
function asMoment(value: unknown): Date | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Half-open date range on `column`. `to` is inclusive of the whole day, which is
 * what "up to and including" means to someone reading a report.
 */
function dateRange(c: Clauses, column: string, from: string | undefined, to: string | undefined): void {
  if (from) c.bind(`${column} >= ?`, from);
  if (to) c.bind(`${column} < (?::date + INTERVAL '1 day')`, to);
}

export interface SheetResult { name: ExportSheetName; rowCount: number }

/**
 * Builds the whole workbook. Each sheet applies the caller's scope and the
 * caller's filters in SQL, so an export is the list the user was looking at,
 * narrowed by the server rather than by the client.
 */
export async function buildExportWorkbook(
  book: ExcelJS.Workbook,
  sheets: ExportSheetName[],
  ctx: { employee: EmployeeProfile; scope: ExportScope; filters: ExportFilterSet },
  cap: number,
): Promise<SheetResult[]> {
  const { employee, scope, filters } = ctx;
  const self = scope === 'own' ? employee.id : null;
  const results: SheetResult[] = [];

  if (sheets.includes('TRF Master')) {
    const where = new Clauses();
    if (self) where.bind('(t.assigned_employee_id = ? OR t.created_by = ?)', self);
    where.contains(['t.trf_number', 'cu.name', 'p.name', 't.batch_number', 'e.full_name', 'ssb.full_name', 't.sample_given_by'], filters.search);
    where.anyOf('t.status', filters.status);
    where.eq('t.assigned_employee_id', filters.employeeId);
    where.contains(['t.trf_number'], filters.trfNumber);
    dateRange(where, 't.trf_date', filters.dateFrom, filters.dateTo);
    where.flag(filters.overdueOnly, OVERDUE_SQL);

    const { rows } = await pool.query(
      `SELECT t.trf_number, t.trf_date, cu.name AS customer_name, p.name AS product_name,
              COALESCE(t.generic_name, p.generic_name) AS generic_name,
              t.batch_number, t.batch_size, t.sample_quantity, t.required_completion_date, t.priority,
              t.status, t.requested_analysis, t.test_requested_other, t.special_instructions, t.analysis_purpose,
              t.dosage_form, t.dosage_form_other, t.manufacturing_location, t.label_claim, t.pack_size, t.pack_type,
              t.storage_condition, t.storage_period, t.manufacturing_date, t.expiry_date,
              t.remarks, t.remarks_status, t.sample_given_by, ssb.full_name AS sample_submitted_by_name, srb.full_name AS sample_received_by_name,
              t.signature_date,
              t.ard_number, t.ard_stage, an.full_name AS analyst_name, t.analysis_start_date,
              ${ASSIGNED_ANALYST_NAMES_SQL} AS assigned_analyst_names,
              t.reporting_status, t.coa_status, t.ard_remarks_status, t.ard_remarks,
              (${ARD_TAT_SQL}) AS tat, t.workflow_status,
              t.sample_received_date,
              e.full_name AS assigned_name,
       (${OVERDUE_SQL}) AS is_overdue,
       COALESCE((
         SELECT json_agg(df.name) FROM trf_dosage_forms tdf JOIN dosage_form_options df ON df.id = tdf.dosage_form_option_id WHERE tdf.trf_id = t.id
       ), '[]'::json) AS dosage_form_options,
       COALESCE((
         SELECT json_agg(tro.name) FROM trf_test_requested ttr JOIN test_requested_options tro ON tro.id = ttr.test_requested_option_id WHERE ttr.trf_id = t.id
       ), '[]'::json) AS test_requested_options
     FROM trfs t
       LEFT JOIN customers cu ON cu.id = t.customer_id
       LEFT JOIN products p ON p.id = t.product_id
       LEFT JOIN employees e ON e.id = t.assigned_employee_id
       LEFT JOIN employees ssb ON ssb.id = t.sample_submitted_by_id
       LEFT JOIN employees srb ON srb.id = t.sample_received_by_id
       LEFT JOIN employees an ON an.id = t.ard_analyst_id
       ${where.where}
       ORDER BY t.trf_number ASC
       LIMIT ${cap + 1}`, where.params);

    results.push({ name: 'TRF Master', rowCount: addSheet(book, 'TRF Master', [
      ...trfMasterColumns(),
      { header: 'Status', key: 'status', width: 20 },
    ], rows.map((r) => ({
      trf_number: r.trf_number,
      trf_date: asDate(r.trf_date),
      customer_name: text(r.customer_name),
      product_name: text(r.product_name),
      generic_name: text(r.generic_name),
      batch_number: text(r.batch_number),
      batch_size: text(r.batch_size),
      sample_quantity: text(r.sample_quantity),
      dosage_form: bulletField(r.dosage_form_options, r.dosage_form, r.dosage_form_other),
      dosage_form_options: bulletField(r.dosage_form_options, null, null),
      dosage_form_other: text(r.dosage_form_other),
      manufacturing_location: text(r.manufacturing_location),
      label_claim: text(r.label_claim),
      pack_size: text(r.pack_size),
      pack_type: text(r.pack_type),
      storage_condition: text(r.storage_condition),
      storage_period: text(r.storage_period),
      manufacturing_date: asDate(r.manufacturing_date),
      expiry_date: asDate(r.expiry_date),
      requested_analysis: bulletField(r.test_requested_options, r.requested_analysis, r.test_requested_other),
      special_instructions: text(r.special_instructions),
      analysis_purpose: text(r.analysis_purpose),
      required_completion_date: asDate(r.required_completion_date),
      remarks: text(r.remarks),
      remarks_status: text(r.remarks_status),
      sample_submitted_by_name: text(r.sample_submitted_by_name),
      sample_received_by_name: text(r.sample_received_by_name),
      signature_date: asDate(r.signature_date),
      ard_number: text(r.ard_number),
      ard_stage: text(r.ard_stage),
      analyst_name: analystNames(r.assigned_analyst_names, r.analyst_name),
      analysis_start_date: asDate(r.analysis_start_date),
      reporting_status: text(r.reporting_status),
      coa_status: text(r.coa_status),
      ard_remarks_status: text(r.ard_remarks_status),
      ard_remarks: text(r.ard_remarks),
      tat: r.tat ?? null,
      workflow_status: text(r.workflow_status),
      sample_received_date: asDate(r.sample_received_date),
      priority: text(r.priority),
      status: text(r.status),
      assigned_name: text(r.assigned_name),
      is_overdue: r.is_overdue ? 'Yes' : 'No',
    })), { statusKey: 'status' }) });
  }

  if (sheets.includes('ARD Tracking')) {
    const where = new Clauses();
    if (self) where.bind('(t.assigned_employee_id = ? OR t.created_by = ?)', self);
    where.contains(['t.ard_number', 't.trf_number', 'cu.name', 'p.name', 't.batch_number', 'an.full_name'], filters.search);
    where.anyOf('t.workflow_status', filters.status);
    where.contains(['t.trf_number'], filters.trfNumber);
    dateRange(where, 't.trf_date', filters.dateFrom, filters.dateTo);

    const { rows } = await pool.query(
      `SELECT t.ard_number, t.trf_number, t.trf_date, cu.name AS customer_name, p.name AS product_name,
              t.batch_number, t.ard_stage, t.requested_analysis, t.test_requested_other, t.special_instructions,
              an.full_name AS analyst_name,
              ${ASSIGNED_ANALYST_NAMES_SQL} AS assigned_analyst_names,
              t.analysis_start_date, t.reporting_status, t.coa_status, t.ard_remarks,
              t.ard_remarks_status, (${ARD_TAT_SQL}) AS tat, t.workflow_status,
              t.sample_received_date,
              COALESCE((
                SELECT json_agg(tro.name) FROM trf_test_requested ttr JOIN test_requested_options tro ON tro.id = ttr.test_requested_option_id WHERE ttr.trf_id = t.id
              ), '[]'::json) AS test_requested_options
       FROM trfs t
       LEFT JOIN customers cu ON cu.id = t.customer_id
       LEFT JOIN products p ON p.id = t.product_id
       LEFT JOIN employees an ON an.id = t.ard_analyst_id
       ${where.where}
       ORDER BY t.ard_number ASC NULLS LAST
       LIMIT ${cap + 1}`, where.params);

    results.push({ name: 'ARD Tracking', rowCount: addSheet(book, 'ARD Tracking', [
      { header: 'TRF No.', key: 'trf_number', width: 18 },
      { header: 'Date of Request', key: 'trf_date' },
      { header: 'Product Name', key: 'product_name', width: 26 },
      { header: 'Batch Number', key: 'batch_number', width: 18 },
      { header: 'Market/Customer', key: 'customer_name', width: 26 },
      { header: 'A.R. No.', key: 'ard_number', width: 18 },
      { header: 'Stage', key: 'ard_stage', width: 20 },
      { header: 'Test Requested', key: 'requested_analysis', width: 34 },
      { header: 'Test Details', key: 'special_instructions', width: 30 },
      { header: 'Analyst Name', key: 'analyst_name', width: 24 },
      { header: 'Date of Analysis', key: 'analysis_start_date' },
      { header: 'COA', key: 'coa_status', width: 16 },
      { header: 'ARD Remark', key: 'ard_remarks', width: 30 },
      { header: 'Final Status', key: 'workflow_status', width: 18 },
      { header: 'Sample Received Date', key: 'sample_received_date' },
    ], rows.map((r) => ({
      ard_number: text(r.ard_number) ?? '—',
      trf_number: r.trf_number,
      trf_date: asDate(r.trf_date),
      product_name: text(r.product_name),
      batch_number: text(r.batch_number),
      customer_name: text(r.customer_name),
      ard_stage: text(r.ard_stage),
      requested_analysis: bulletField(r.test_requested_options, r.requested_analysis, r.test_requested_other),
      special_instructions: text(r.special_instructions),
      analyst_name: analystNames(r.assigned_analyst_names, r.analyst_name),
      analysis_start_date: asDate(r.analysis_start_date),
      coa_status: text(r.coa_status),
      ard_remarks: text(r.ard_remarks),
      workflow_status: text(r.workflow_status),
      sample_received_date: asDate(r.sample_received_date),
    })), { statusKey: 'ard_stage' }) });
  }

  if (sheets.includes('Analysis')) {
    const where = new Clauses();
    if (self) where.bind('a.assigned_employee_id = ?', self);
    where.contains(['t.trf_number', 'a.test_name', 'p.name', 't.batch_number', 'e.full_name'], filters.search);
    where.anyOf('a.status', filters.status);
    where.eq('a.assigned_employee_id', filters.employeeId);
    where.contains(['t.trf_number'], filters.trfNumber);
    dateRange(where, 'a.due_date', filters.dueFrom, filters.dueTo);
    where.flag(filters.delayedOnly, DELAYED_SQL);

    const { rows } = await pool.query(
      `SELECT t.trf_number, p.name AS product_name, t.batch_number, a.test_name,
              a.test_method, a.specification, r.result_value, r.result_text, r.unit,
              r.lower_limit, r.upper_limit, (${OUTCOME_SQL}) AS outcome,
              e.full_name AS analyst_name, a.assigned_date, a.due_date,
              a.start_date, a.completion_date, a.status, (${DELAYED_SQL}) AS is_delayed,
              a.remarks
       FROM analysis_tests a
       JOIN trfs t ON t.id = a.trf_id
       LEFT JOIN products p ON p.id = t.product_id
       LEFT JOIN employees e ON e.id = a.assigned_employee_id
       LEFT JOIN analysis_results r ON r.analysis_test_id = a.id
       ${where.where}
       ORDER BY t.trf_number ASC, a.test_name ASC
       LIMIT ${cap + 1}`, where.params);

    results.push({ name: 'Analysis', rowCount: addSheet(book, 'Analysis', [
      { header: 'TRF No.', key: 'trf_number', width: 18 },
      { header: 'Product', key: 'product_name', width: 26 },
      { header: 'Batch No.', key: 'batch_number', width: 18 },
      { header: 'Test', key: 'test_name', width: 24 },
      { header: 'Method', key: 'test_method', width: 20 },
      { header: 'Specification', key: 'specification', width: 24 },
      { header: 'Result', key: 'result', width: 14 },
      { header: 'Unit', key: 'unit' },
      { header: 'Lower Limit', key: 'lower_limit' },
      { header: 'Upper Limit', key: 'upper_limit' },
      { header: 'Outcome', key: 'outcome', width: 16 },
      { header: 'Analyst', key: 'analyst_name', width: 24 },
      { header: 'Assigned Date', key: 'assigned_date' },
      { header: 'Due Date', key: 'due_date' },
      { header: 'Start Date', key: 'start_date' },
      { header: 'Completion Date', key: 'completion_date' },
      { header: 'Status', key: 'status', width: 18 },
      { header: 'Delayed', key: 'is_delayed' },
      { header: 'Remarks', key: 'remarks', width: 30 },
    ], rows.map((r) => ({
      trf_number: r.trf_number,
      product_name: text(r.product_name),
      batch_number: text(r.batch_number),
      test_name: text(r.test_name),
      test_method: text(r.test_method),
      specification: text(r.specification),
      // A result is either a number or a reading in words, so they share one column.
      result: r.result_value !== null && r.result_value !== undefined
        ? String(r.result_value)
        : (text(r.result_text) ?? '—'),
      unit: text(r.unit),
      lower_limit: text(r.lower_limit),
      upper_limit: text(r.upper_limit),
      outcome: text(r.outcome),
      analyst_name: text(r.analyst_name),
      assigned_date: asDate(r.assigned_date),
      due_date: asDate(r.due_date),
      start_date: asDate(r.start_date),
      completion_date: asDate(r.completion_date),
      status: text(r.status),
      is_delayed: r.is_delayed ? 'Yes' : 'No',
      remarks: text(r.remarks),
    })), { statusKey: 'status' }) });
  }

  if (sheets.includes('Assignments')) {
    const where = new Clauses();
    if (self) where.bind('a.assigned_employee_id = ?', self);
    where.contains(['t.trf_number', 'a.test_name', 'cu.name', 'p.name', 't.batch_number', 'e.full_name'], filters.search);
    where.anyOf('a.status', filters.status);
    where.eq('a.assigned_employee_id', filters.employeeId);
    where.contains(['t.trf_number'], filters.trfNumber);
    dateRange(where, 'a.due_date', filters.dueFrom, filters.dueTo);
    where.flag(filters.delayedOnly, DELAYED_SQL);

    const { rows } = await pool.query(
      `SELECT t.trf_number, cu.name AS customer_name, p.name AS product_name, t.batch_number,
              a.test_name, a.test_method, a.specification, e.full_name AS assigned_name,
              a.assigned_date, a.due_date, a.status, (${DELAYED_SQL}) AS is_delayed
       FROM analysis_tests a
       JOIN trfs t ON t.id = a.trf_id
       LEFT JOIN customers cu ON cu.id = t.customer_id
       LEFT JOIN products p ON p.id = t.product_id
       LEFT JOIN employees e ON e.id = a.assigned_employee_id
       ${where.where}
       ORDER BY t.trf_number ASC, a.test_name ASC
       LIMIT ${cap + 1}`, where.params);

    results.push({ name: 'Assignments', rowCount: addSheet(book, 'Assignments', [
      { header: 'TRF No.', key: 'trf_number', width: 18 },
      { header: 'Customer', key: 'customer_name', width: 26 },
      { header: 'Product', key: 'product_name', width: 26 },
      { header: 'Batch No.', key: 'batch_number', width: 18 },
      { header: 'Test', key: 'test_name', width: 24 },
      { header: 'Method', key: 'test_method', width: 20 },
      { header: 'Specification', key: 'specification', width: 24 },
      { header: 'Assigned Employee', key: 'assigned_name', width: 24 },
      { header: 'Assigned Date', key: 'assigned_date' },
      { header: 'Due Date', key: 'due_date' },
      { header: 'Status', key: 'status', width: 18 },
      { header: 'Delayed', key: 'is_delayed' },
    ], rows.map((r) => ({
      trf_number: r.trf_number,
      customer_name: text(r.customer_name),
      product_name: text(r.product_name),
      batch_number: text(r.batch_number),
      test_name: text(r.test_name),
      test_method: text(r.test_method),
      specification: text(r.specification),
      assigned_name: text(r.assigned_name),
      assigned_date: asDate(r.assigned_date),
      due_date: asDate(r.due_date),
      status: text(r.status),
      is_delayed: r.is_delayed ? 'Yes' : 'No',
    })), { statusKey: 'status' }) });
  }

  // Employees and the audit log are directory-wide, so they never appear for a
  // scoped caller and their queries are simply not run.
  if (sheets.includes('Employees')) {
    const { rows } = await pool.query(
      `SELECT e.employee_code, e.full_name, d.name AS department_name, e.designation,
              e.email, e.phone, e.role, e.is_active, e.must_change_password, e.locked_until
       FROM employees e LEFT JOIN departments d ON d.id = e.department_id
       ORDER BY e.full_name ASC
       LIMIT ${cap + 1}`);
    results.push({ name: 'Employees', rowCount: addSheet(book, 'Employees', [
      { header: 'Employee Code', key: 'employee_code', width: 16 },
      { header: 'Name', key: 'full_name', width: 26 },
      { header: 'Department', key: 'department_name', width: 22 },
      { header: 'Designation', key: 'designation', width: 22 },
      { header: 'Email', key: 'email', width: 28 },
      { header: 'Phone', key: 'phone', width: 16 },
      { header: 'Role', key: 'role', width: 14 },
      { header: 'Active', key: 'is_active' },
      { header: 'Must Change Password', key: 'must_change_password' },
      { header: 'Locked Until', key: 'locked_until' },
    ], rows.map((r) => ({
      employee_code: text(r.employee_code),
      full_name: text(r.full_name),
      department_name: text(r.department_name),
      designation: text(r.designation),
      email: text(r.email),
      phone: text(r.phone),
      role: text(r.role),
      is_active: r.is_active ? 'Yes' : 'No',
      must_change_password: r.must_change_password ? 'Yes' : 'No',
      locked_until: asDate(r.locked_until),
    }))) });
  }

  if (sheets.includes('COA')) {
    const where = new Clauses();
    if (self) where.bind('(c.prepared_by = ? OR c.approved_by = ?)', self);
    where.contains(['c.coa_number', 't.trf_number', 'cu.name', 'p.name', 't.batch_number'], filters.search);
    where.anyOf('c.status', filters.status);
    where.contains(['t.trf_number'], filters.trfNumber);
    dateRange(where, 't.trf_date', filters.dateFrom, filters.dateTo);

    const { rows } = await pool.query(
      `SELECT c.coa_number, t.trf_number, cu.name AS customer_name, p.name AS product_name,
              t.batch_number, t.trf_date, c.status, c.remarks,
              prep.full_name AS prepared_name, rev.full_name AS reviewed_name,
              appr.full_name AS approved_name, iss.full_name AS issued_name,
              c.issued_at,
              (SELECT count(*)::int FROM coa_lines l WHERE l.coa_id = c.id) AS line_count,
              (SELECT count(*)::int FROM coa_lines l WHERE l.coa_id = c.id AND l.outcome = 'Fail') AS failed_count
       FROM coas c
       JOIN trfs t ON t.id = c.trf_id
       LEFT JOIN customers cu ON cu.id = t.customer_id
       LEFT JOIN products p ON p.id = t.product_id
       LEFT JOIN employees prep ON prep.id = c.prepared_by
       LEFT JOIN employees rev ON rev.id = c.reviewed_by
       LEFT JOIN employees appr ON appr.id = c.approved_by
       LEFT JOIN employees iss ON iss.id = c.issued_by
       ${where.where}
       ORDER BY COALESCE(c.coa_number, t.trf_number) ASC
       LIMIT ${cap + 1}`, where.params);

    results.push({ name: 'COA', rowCount: addSheet(book, 'COA', [
      { header: 'COA No.', key: 'coa_number', width: 20 },
      { header: 'TRF No.', key: 'trf_number', width: 18 },
      { header: 'Customer', key: 'customer_name', width: 26 },
      { header: 'Product', key: 'product_name', width: 26 },
      { header: 'Batch No.', key: 'batch_number', width: 18 },
      { header: 'TRF Date', key: 'trf_date' },
      { header: 'Status', key: 'status', width: 16 },
      { header: 'Tests', key: 'line_count' },
      { header: 'Failed Tests', key: 'failed_count' },
      { header: 'Prepared By', key: 'prepared_name', width: 22 },
      { header: 'Reviewed By', key: 'reviewed_name', width: 22 },
      { header: 'Approved By', key: 'approved_name', width: 22 },
      { header: 'Issued By', key: 'issued_name', width: 22 },
      { header: 'Issued Date', key: 'issued_at' },
      { header: 'Remarks', key: 'remarks', width: 30 },
    ], rows.map((r) => ({
      coa_number: text(r.coa_number) ?? '(not issued)',
      trf_number: r.trf_number,
      customer_name: text(r.customer_name),
      product_name: text(r.product_name),
      batch_number: text(r.batch_number),
      trf_date: asDate(r.trf_date),
      status: text(r.status),
      line_count: r.line_count,
      failed_count: r.failed_count,
      prepared_name: text(r.prepared_name),
      reviewed_name: text(r.reviewed_name),
      approved_name: text(r.approved_name),
      issued_name: text(r.issued_name),
      issued_at: asDate(r.issued_at),
      remarks: text(r.remarks),
    })), { statusKey: 'status' }) });
  }

  if (sheets.includes('Dashboard Data')) {
    const trfWhere = new Clauses();
    if (self) trfWhere.bind('(t.assigned_employee_id = ? OR t.created_by = ?)', self);
    const testWhere = new Clauses();
    if (self) testWhere.bind('a.assigned_employee_id = ?', self);
    const coaWhere = new Clauses();
    if (self) coaWhere.bind('(c.prepared_by = ? OR c.approved_by = ?)', self);

    const [trfCounts, testCounts, coaCounts, overdue] = await Promise.all([
      pool.query<{ status: string; count: string }>(
        `SELECT t.status, count(*)::text AS count FROM trfs t ${trfWhere.where} GROUP BY t.status`,
        trfWhere.params),
      pool.query<{ status: string; count: string }>(
        `SELECT a.status, count(*)::text AS count FROM analysis_tests a ${testWhere.where} GROUP BY a.status`,
        testWhere.params),
      pool.query<{ status: string; count: string }>(
        `SELECT c.status, count(*)::text AS count FROM coas c ${coaWhere.where} GROUP BY c.status`,
        coaWhere.params),
      pool.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM trfs t WHERE ${OVERDUE_SQL}${
          self ? ' AND (t.assigned_employee_id = $1 OR t.created_by = $1)' : ''}`,
        self ? [self] : []),
    ]);

    const rows: Row[] = [
      { area: 'TRF', item: 'New', count: countOf(trfCounts.rows, 'New') },
      { area: 'TRF', item: 'Assigned', count: countOf(trfCounts.rows, 'Assigned') },
      { area: 'TRF', item: 'In Progress', count: countOf(trfCounts.rows, 'In Progress') },
      { area: 'TRF', item: 'Analysis Completed', count: countOf(trfCounts.rows, 'Analysis Completed') },
      { area: 'TRF', item: 'COA Pending', count: countOf(trfCounts.rows, 'COA Pending') },
      { area: 'TRF', item: 'Completed', count: countOf(trfCounts.rows, 'Completed') },
      { area: 'TRF', item: 'Cancelled', count: countOf(trfCounts.rows, 'Cancelled') },
      { area: 'TRF', item: 'Overdue', count: Number(overdue.rows[0].count) },
      { area: 'Analysis', item: 'Assigned', count: countOf(testCounts.rows, 'Assigned') },
      { area: 'Analysis', item: 'In Progress', count: countOf(testCounts.rows, 'In Progress') },
      { area: 'Analysis', item: 'Completed', count: countOf(testCounts.rows, 'Completed') },
      { area: 'Analysis', item: 'Re-test Required', count: countOf(testCounts.rows, 'Re-test Required') },
      { area: 'Analysis', item: 'Cancelled', count: countOf(testCounts.rows, 'Cancelled') },
      { area: 'COA', item: 'Draft', count: countOf(coaCounts.rows, 'Draft') },
      { area: 'COA', item: 'Under Review', count: countOf(coaCounts.rows, 'Under Review') },
      { area: 'COA', item: 'Approved', count: countOf(coaCounts.rows, 'Approved') },
      { area: 'COA', item: 'Issued', count: countOf(coaCounts.rows, 'Issued') },
    ];

    results.push({ name: 'Dashboard Data', rowCount: addSheet(book, 'Dashboard Data', [
      { header: 'Area', key: 'area', width: 16 },
      { header: 'Item', key: 'item', width: 24 },
      { header: 'Count', key: 'count', width: 12 },
    ], rows) });
  }

  if (sheets.includes('Monthly Performance')) {
    const month = filters.dateFrom ?? today(); // dateFrom carries YYYY-MM for monthly performance
    const [yearStr, monthStr] = month.split('-');
    const year = Number(yearStr);
    const monthNum = Number(monthStr);
    const monthStart = `${year}-${String(monthNum).padStart(2, '0')}-01`;
    const lastDay = new Date(year, monthNum, 0).getDate();
    const monthEnd = `${year}-${String(monthNum).padStart(2, '0')}-${String(lastDay).padStart(2, '0')} 23:59:59`;

    const where = new Clauses();
    if (self) where.bind('e.id = ?', self);

    const { rows } = await pool.query<{
      employee_id: number;
      employee_name: string;
      designation: string;
      department_name: string;
      employee_code: string;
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
      outcome_not_specified: string;
      outcome_na: string;
      avg_turnaround_days: string | null;
      reviewed_total: string;
      rank: string | null;
    }>(`
      WITH
      base_employees AS (
        SELECT e.id AS employee_id, e.full_name AS employee_name, e.designation, e.employee_code,
               COALESCE(d.name, '') AS department_name
        FROM employees e
        LEFT JOIN departments d ON d.id = e.department_id
        WHERE e.is_active = TRUE
          AND e.designation NOT IN (${EXCLUDED_DESIGNATIONS.map((_, i) => `$${i + 10}`).join(', ')})
      ),
      trfs_created_cte AS (
        SELECT t.created_by AS emp_id, count(*)::int AS cnt
        FROM trfs t
        WHERE t.deleted_at IS NULL
          AND t.trf_date >= $1::date
          AND t.trf_date <= $2::date
        GROUP BY t.created_by
      ),
      trfs_worked_cte AS (
        SELECT ataa.analyst_id AS emp_id, count(DISTINCT ata.trf_id)::int AS cnt
        FROM ard_test_assignments ata
        JOIN ard_test_assignment_analysts ataa ON ataa.assignment_id = ata.id
        WHERE ata.assigned_at >= $3::timestamptz
          AND ata.assigned_at <= $4::timestamptz
          AND ata.status <> 'Cancelled'
        GROUP BY ataa.analyst_id
      ),
      trfs_completed_cte AS (
        SELECT ataa.analyst_id AS emp_id, count(DISTINCT ata.trf_id)::int AS cnt
        FROM ard_test_assignments ata
        JOIN ard_test_assignment_analysts ataa ON ataa.assignment_id = ata.id
        JOIN trfs t ON t.id = ata.trf_id
        WHERE ataa.analyst_id IS NOT NULL
          AND t.workflow_status = 'Completed'
          AND t.locked_at >= $3::timestamptz
          AND t.locked_at <= $4::timestamptz
          AND t.deleted_at IS NULL
          AND ata.status <> 'Cancelled'
        GROUP BY ataa.analyst_id
      ),
      assignments_cte AS (
        SELECT ataa.analyst_id AS emp_id, ata.id AS assignment_id, ata.assigned_at, ata.due_date, ata.status,
               r.review_status, r.outcome, r.submitted_at, r.reviewed_at
        FROM ard_test_assignments ata
        JOIN ard_test_assignment_analysts ataa ON ataa.assignment_id = ata.id
        LEFT JOIN ard_assignment_results r ON r.assignment_id = ata.id
        WHERE ata.assigned_at >= $3::timestamptz
          AND ata.assigned_at <= $4::timestamptz
          AND ata.status <> 'Cancelled'
      ),
      rejections_cte AS (
        SELECT ataa.analyst_id AS emp_id, ath.assignment_id
        FROM ard_test_assignment_history ath
        JOIN ard_test_assignments ata ON ata.id = ath.assignment_id
        JOIN ard_test_assignment_analysts ataa ON ataa.assignment_id = ata.id
        WHERE ath.action = 'RESULT_REJECTED'
          AND ath.changed_at >= $3::timestamptz
          AND ath.changed_at <= $4::timestamptz
      ),
      retests_cte AS (
        SELECT ataa.analyst_id AS emp_id, ath.assignment_id
        FROM ard_test_assignment_history ath
        JOIN ard_test_assignments ata ON ata.id = ath.assignment_id
        JOIN ard_test_assignment_analysts ataa ON ataa.assignment_id = ata.id
        WHERE ath.action = 'STATUS_CHANGED'
          AND ath.new_status = 'Re-test Required'
          AND ath.changed_at >= $3::timestamptz
          AND ath.changed_at <= $4::timestamptz
      ),
      ftr_cte AS (
        SELECT ataa.analyst_id AS emp_id, count(*)::int AS cnt
        FROM ard_assignment_results r
        JOIN ard_test_assignments ata ON ata.id = r.assignment_id
        JOIN ard_test_assignment_analysts ataa ON ataa.assignment_id = ata.id
        WHERE r.review_status = 'Approved'
          AND r.reviewed_at >= $3::timestamptz
          AND r.reviewed_at <= $4::timestamptz
          AND NOT EXISTS (
            SELECT 1 FROM ard_test_assignment_history ath
            WHERE ath.assignment_id = r.assignment_id
              AND ath.action = 'RESULT_REJECTED'
              AND ath.changed_at < r.reviewed_at
          )
        GROUP BY ataa.analyst_id
      ),
      turnaround_cte AS (
        SELECT ataa.analyst_id AS emp_id,
               avg(EXTRACT(EPOCH FROM (r.submitted_at - ata.assigned_at)) / 86400)::numeric(10,2) AS avg_days
        FROM ard_assignment_results r
        JOIN ard_test_assignments ata ON ata.id = r.assignment_id
        JOIN ard_test_assignment_analysts ataa ON ataa.assignment_id = ata.id
        WHERE r.submitted_at IS NOT NULL
          AND r.submitted_at >= $3::timestamptz
          AND r.submitted_at <= $4::timestamptz
        GROUP BY ataa.analyst_id
      ),
      open_at_end_cte AS (
        SELECT ataa.analyst_id AS emp_id,
               count(*)::int AS open_cnt,
               count(*) FILTER (WHERE ata.due_date IS NOT NULL AND ata.due_date < $5::date AND ata.status NOT IN ('Completed', 'Cancelled'))::int AS overdue_cnt
        FROM ard_test_assignments ata
        JOIN ard_test_assignment_analysts ataa ON ataa.assignment_id = ata.id
        WHERE ata.assigned_at <= $5::timestamptz
          AND ata.status NOT IN ('Completed', 'Cancelled')
        GROUP BY ataa.analyst_id
      ),
      combined AS (
        SELECT
          e.employee_id,
          e.employee_name,
          e.designation,
          e.department_name,
          e.employee_code,
          COALESCE(tc.cnt, 0) AS trfs_created,
          COALESCE(tw.cnt, 0) AS trfs_worked_on,
          COALESCE(tcomp.cnt, 0) AS trfs_completed,
          COALESCE(count(a.assignment_id), 0) AS tests_assigned,
          COALESCE(count(a.assignment_id) FILTER (WHERE a.submitted_at IS NOT NULL), 0) AS tests_submitted,
          COALESCE(count(a.assignment_id) FILTER (WHERE a.review_status = 'Approved' AND a.reviewed_at >= $3::timestamptz AND a.reviewed_at <= $4::timestamptz), 0) AS tests_approved,
          COALESCE(count(DISTINCT rej.assignment_id), 0) AS tests_rejected,
          COALESCE(rt.cnt, 0) AS tests_retests,
          COALESCE(o.open_cnt, 0) AS tests_open_at_month_end,
          COALESCE(o.overdue_cnt, 0) AS tests_overdue_at_month_end,
          CASE
            WHEN (COALESCE(count(a.assignment_id) FILTER (WHERE a.review_status = 'Approved' AND a.reviewed_at >= $3::timestamptz AND a.reviewed_at <= $4::timestamptz), 0) +
                  COALESCE(count(DISTINCT rej.assignment_id), 0)) = 0 THEN NULL
            ELSE round(100.0 * COALESCE(count(a.assignment_id) FILTER (WHERE a.review_status = 'Approved' AND a.reviewed_at >= $3::timestamptz AND a.reviewed_at <= $4::timestamptz), 0) /
                 (COALESCE(count(a.assignment_id) FILTER (WHERE a.review_status = 'Approved' AND a.reviewed_at >= $3::timestamptz AND a.reviewed_at <= $4::timestamptz), 0) +
                  COALESCE(count(DISTINCT rej.assignment_id), 0)), 1)
          END AS accuracy_pct,
          COALESCE(ftr.cnt, 0) AS first_time_right_pct,
          COALESCE(count(a.assignment_id) FILTER (WHERE a.review_status = 'Approved' AND a.outcome = 'Pass'), 0) AS outcome_pass,
          COALESCE(count(a.assignment_id) FILTER (WHERE a.review_status = 'Approved' AND a.outcome = 'Fail'), 0) AS outcome_fail,
          COALESCE(count(a.assignment_id) FILTER (WHERE a.review_status = 'Approved' AND a.outcome = 'Not Specified'), 0) AS outcome_not_specified,
          COALESCE(count(a.assignment_id) FILTER (WHERE a.review_status = 'Approved' AND a.outcome = 'NA'), 0) AS outcome_na,
          t.avg_days AS avg_turnaround_days,
          COALESCE(count(a.assignment_id) FILTER (WHERE a.review_status = 'Approved' AND a.reviewed_at >= $3::timestamptz AND a.reviewed_at <= $4::timestamptz), 0) +
          COALESCE(count(DISTINCT rej.assignment_id), 0) AS reviewed_total
        FROM base_employees e
        LEFT JOIN trfs_created_cte tc ON tc.emp_id = e.employee_id
        LEFT JOIN trfs_worked_cte tw ON tw.emp_id = e.employee_id
        LEFT JOIN trfs_completed_cte tcomp ON tcomp.emp_id = e.employee_id
        LEFT JOIN assignments_cte a ON a.emp_id = e.employee_id
        LEFT JOIN rejections_cte rej ON rej.emp_id = e.employee_id
        LEFT JOIN retests_cte rt ON rt.emp_id = e.employee_id
        LEFT JOIN ftr_cte ftr ON ftr.emp_id = e.employee_id
        LEFT JOIN turnaround_cte t ON t.emp_id = e.employee_id
        LEFT JOIN open_at_end_cte o ON o.emp_id = e.employee_id
        ${where.where ? `AND ${where.where}` : ''}
        GROUP BY e.employee_id, e.employee_name, e.designation, e.department_name, e.employee_code,
                 tc.cnt, tw.cnt, tcomp.cnt, rt.cnt, o.open_cnt, o.overdue_cnt, ftr.cnt, t.avg_days
      ),
      ranked AS (
        SELECT *,
               CASE
                 WHEN reviewed_total >= 3
                 THEN RANK() OVER (
                   ORDER BY
                     accuracy_pct DESC NULLS LAST,
                     first_time_right_pct DESC NULLS LAST,
                     tests_approved DESC,
                     avg_turnaround_days ASC NULLS LAST,
                     employee_name ASC
                 )
                 ELSE NULL
               END AS rank
        FROM combined
      )
      SELECT
        employee_id,
        employee_name,
        designation,
        department_name,
        employee_code,
        trfs_created::text,
        trfs_worked_on::text,
        trfs_completed::text,
        tests_assigned::text,
        tests_submitted::text,
        tests_approved::text,
        tests_rejected::text,
        tests_retests::text,
        tests_open_at_month_end::text,
        tests_overdue_at_month_end::text,
        accuracy_pct::text,
        first_time_right_pct::text,
        outcome_pass::text,
        outcome_fail::text,
        outcome_not_specified::text,
        outcome_na::text,
        avg_turnaround_days::text,
        reviewed_total::text,
        rank
      FROM ranked
      ORDER BY
        CASE WHEN rank IS NULL THEN 1 ELSE 0 END,
        rank ASC NULLS LAST,
        employee_name ASC
    `, [monthStart, monthEnd, monthStart, monthEnd, monthEnd, ...EXCLUDED_DESIGNATIONS, ...where.params]);

    const dataRows = rows.map((r) => ({
      employeeName: r.employee_name,
      designation: r.designation,
      department: r.department_name,
      trfsCreated: Number(r.trfs_created),
      trfsWorkedOn: Number(r.trfs_worked_on),
      trfsCompleted: Number(r.trfs_completed),
      testsAssigned: Number(r.tests_assigned),
      testsSubmitted: Number(r.tests_submitted),
      testsApproved: Number(r.tests_approved),
      testsRejected: Number(r.tests_rejected),
      testsRetests: Number(r.tests_retests),
      testsOpenAtMonthEnd: Number(r.tests_open_at_month_end),
      testsOverdueAtMonthEnd: Number(r.tests_overdue_at_month_end),
      accuracyPct: r.accuracy_pct !== null ? Number(r.accuracy_pct) : 'n/a',
      firstTimeRightPct: r.first_time_right_pct !== null ? Number(r.first_time_right_pct) : 'n/a',
      outcomePass: Number(r.outcome_pass),
      outcomeFail: Number(r.outcome_fail),
      outcomeNotSpecified: Number(r.outcome_not_specified),
      outcomeNa: Number(r.outcome_na),
      avgTurnaroundDays: r.avg_turnaround_days !== null ? Number(r.avg_turnaround_days) : 'n/a',
      rank: r.rank !== null ? Number(r.rank) : 'n/a',
    }));

    // Add team totals row
    if (dataRows.length > 0) {
      type DataRow = typeof dataRows[0];
      const sum = (field: keyof DataRow) => dataRows.reduce((acc, r) => acc + (typeof r[field] === 'number' ? (r[field] as number) : 0), 0);
      const totalApproved = sum('testsApproved');
      const totalRejected = sum('testsRejected');
      const totalSubmitted = sum('testsSubmitted');
      const totalFirstTimeRight = dataRows.reduce((acc, r) => acc + (typeof r.firstTimeRightPct === 'number' ? Math.round((r.firstTimeRightPct as number) * r.testsSubmitted / 100) : 0), 0);
      const hasTurnaround = dataRows.some(r => typeof r.avgTurnaroundDays === 'number');

      dataRows.push({
        employeeName: 'TOTAL',
        designation: '',
        department: '',
        trfsCreated: sum('trfsCreated'),
        trfsWorkedOn: sum('trfsWorkedOn'),
        trfsCompleted: sum('trfsCompleted'),
        testsAssigned: sum('testsAssigned'),
        testsSubmitted: sum('testsSubmitted'),
        testsApproved: totalApproved,
        testsRejected: totalRejected,
        testsRetests: sum('testsRetests'),
        testsOpenAtMonthEnd: sum('testsOpenAtMonthEnd'),
        testsOverdueAtMonthEnd: sum('testsOverdueAtMonthEnd'),
        accuracyPct: totalApproved + totalRejected === 0 ? 'n/a' : Math.round(1000 * totalApproved / (totalApproved + totalRejected)) / 10,
        firstTimeRightPct: totalSubmitted === 0 ? 'n/a' : Math.round(1000 * totalFirstTimeRight / totalSubmitted) / 10,
        outcomePass: sum('outcomePass'),
        outcomeFail: sum('outcomeFail'),
        outcomeNotSpecified: sum('outcomeNotSpecified'),
        outcomeNa: sum('outcomeNa'),
        avgTurnaroundDays: hasTurnaround
          ? Math.round(100 * dataRows.filter(r => typeof r.avgTurnaroundDays === 'number').reduce((acc, r) => acc + (r.avgTurnaroundDays as number), 0) / dataRows.filter(r => typeof r.avgTurnaroundDays === 'number').length) / 100
          : 'n/a',
        rank: '',
      });
    }

    results.push({ name: 'Monthly Performance', rowCount: addSheet(book, 'Monthly Performance', [
      { header: 'Employee', key: 'employeeName', width: 28 },
      { header: 'Designation', key: 'designation', width: 20 },
      { header: 'Department', key: 'department', width: 22 },
      { header: 'TRFs Created', key: 'trfsCreated', width: 16 },
      { header: 'TRFs Worked On', key: 'trfsWorkedOn', width: 16 },
      { header: 'TRFs Completed', key: 'trfsCompleted', width: 16 },
      { header: 'Tests Assigned', key: 'testsAssigned', width: 16 },
      { header: 'Tests Submitted', key: 'testsSubmitted', width: 18 },
      { header: 'Tests Approved', key: 'testsApproved', width: 16 },
      { header: 'Tests Rejected', key: 'testsRejected', width: 16 },
      { header: 'Retests Required', key: 'testsRetests', width: 18 },
      { header: 'Open at Month End', key: 'testsOpenAtMonthEnd', width: 20 },
      { header: 'Overdue at Month End', key: 'testsOverdueAtMonthEnd', width: 22 },
      { header: 'Accuracy %', key: 'accuracyPct', width: 14 },
      { header: 'First-Time-Right %', key: 'firstTimeRightPct', width: 20 },
      { header: 'Pass', key: 'outcomePass', width: 10 },
      { header: 'Fail', key: 'outcomeFail', width: 10 },
      { header: 'Not Specified', key: 'outcomeNotSpecified', width: 16 },
      { header: 'NA', key: 'outcomeNa', width: 8 },
      { header: 'Avg Turnaround (days)', key: 'avgTurnaroundDays', width: 22 },
      { header: 'Rank', key: 'rank', width: 8 },
    ], dataRows) });
  }

  if (sheets.includes('Audit Log')) {
    // The Audit Log screen's filters apply here too, so the file is the trail the
    // person was reading rather than the whole history.
    const where = new Clauses();
    if (filters.search) {
      where.contains(['a.user_name', 'a.action', 'a.record_ref', 'a.record_type'], filters.search);
    }
    where.contains(['a.record_ref'], filters.trfNumber || filters.recordRef || '');
    dateRange(where, 'a.created_at', filters.dateFrom, filters.dateTo);
    // Module and action travel as a comma-separated list, the same way the status
    // filter does, so a single value needs no special handling.
    where.anyOf('a.module', filters.module);
    where.anyOf('a.action', filters.action);

    const { rows } = await pool.query(
      `SELECT a.user_name, a.action, a.module, a.record_type, a.record_ref,
              a.old_value, a.new_value, a.created_at
       FROM audit_logs a
       ${where.where}
       ORDER BY a.created_at DESC
       LIMIT ${cap + 1}`, where.params);
    results.push({ name: 'Audit Log', rowCount: addSheet(book, 'Audit Log', [
      { header: 'When', key: 'created_at', width: 20 },
      { header: 'User', key: 'user_name', width: 24 },
      { header: 'Action', key: 'action', width: 30 },
      { header: 'Module', key: 'module', width: 14 },
      { header: 'Record Type', key: 'record_type', width: 16 },
      { header: 'Record', key: 'record_ref', width: 20 },
      { header: 'Previous', key: 'old_value', width: 34 },
      { header: 'New', key: 'new_value', width: 34 },
    ], rows.map((r) => ({
      // The moment of the change, to the second: "on the 4th" is not enough to
      // order two edits made on the same day.
      created_at: asMoment(r.created_at),
      user_name: text(r.user_name) ?? 'System',
      action: text(r.action),
      module: text(r.module),
      record_type: text(r.record_type),
      record_ref: text(r.record_ref),
      old_value: renderJson(r.old_value),
      new_value: renderJson(r.new_value),
    })), { momentKey: 'created_at' }) });
  }

  return results;
}

function countOf(rows: { status: string; count: string }[], status: string): number {
  return Number(rows.find((r) => r.status === status)?.count ?? 0);
}

/** Audit values are JSONB; a reader wants the pairs, not the braces. */
function renderJson(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (typeof value !== 'object') return String(value);
  return Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== null && v !== undefined)
    .map(([k, v]) => `${k}: ${String(v)}`)
    .join(', ') || null;
}

/**
 * Records who exported what, because an export is a disclosure of data. This one
 * audit row is not part of the caller's business transaction, so it is written
 * in its own; it must survive even if nothing else did.
 */
export async function auditExport(
  employee: EmployeeProfile,
  sheets: ExportSheetName[],
  filters: string,
  rowCounts: Record<string, number>,
): Promise<void> {
  const client = await pool.connect();
  try {
    await writeAudit(client, {
      userId: employee.id, userName: employee.fullName,
      action: 'report.exported', module: 'reports',
      recordType: 'Export', recordRef: `TRF-EXPORT-${today()}`,
      newValue: { sheets, filters, rowCounts },
    });
  } finally {
    client.release();
  }
}