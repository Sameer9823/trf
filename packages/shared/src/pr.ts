import { Paginated } from './core.js';
import { Role } from './permissions.js';
import { EmployeeProfile } from './auth.js';

export const PR_STATUSES = ['Draft', 'Submitted', 'Approved', 'Rejected', 'Cancelled'] as const;
export type PrStatus = (typeof PR_STATUSES)[number];

export const PR_SORT_FIELDS = ['prNumber', 'prDate', 'status', 'remarks', 'createdAt', 'createdByName', 'firstSrNo', 'firstItemDescription', 'firstVendor', 'firstSupplier', 'firstQty', 'firstUom'] as const;
export type PrSortField = (typeof PR_SORT_FIELDS)[number];

export const DEFAULT_PR_FILTERS = {
  page: 1,
  pageSize: 25,
  search: '',
  status: [] as PrStatus[],
  dateFrom: undefined as string | undefined,
  dateTo: undefined as string | undefined,
  sortBy: 'prDate' as PrSortField,
  sortDir: 'desc' as 'asc' | 'desc',
};

export interface PurchaseRequestItem {
  id: number;
  prId: number;
  srNo: number;
  itemDescription: string;
  vendor: string | null;
  supplier: string | null;
  qty: number;
  uom: string;
  createdAt: string;
  updatedAt: string;
}

export interface PurchaseRequestSignoff {
  id: number;
  prId: number;
  role: 'Requested By' | 'Verified By' | 'Approved By';
  name: string | null;
  designation: string | null;
  signature: string | null;
  signedAt: string | null;
  signedBy: number | null;
}

export interface PurchaseRequestListItem {
  id: number;
  prNumber: string;
  prDate: string;
  status: PrStatus;
  remarks: string | null;
  createdBy: number | null;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
  itemCount: number;
  firstSrNo: number | null;
  firstItemDescription: string | null;
  firstVendor: string | null;
  firstSupplier: string | null;
  firstQty: number | null;
  firstUom: string | null;
}

export interface PurchaseRequestDetail extends PurchaseRequestListItem {
  items: PurchaseRequestItem[];
  signoffs: PurchaseRequestSignoff[];
  gmApproverId: number | null;
  directorApproverId: number | null;
  finalApproverId: number | null;
  gmApprovedAt: string | null;
  directorApprovedAt: string | null;
  finalApprovedAt: string | null;
  rejectedAt: string | null;
  rejectionReason: string | null;
  createdByEmail: string | null;
  emailStatus: string;
  lastEmailError: string | null;
}

export type PurchaseRequestListPage = Paginated<PurchaseRequestListItem>;

export interface PrFilters {
  page: number;
  pageSize: number;
  search: string;
  status: PrStatus[];
  dateFrom?: string;
  dateTo?: string;
  sortBy: PrSortField;
  sortDir: 'asc' | 'desc';
}

export const PURCHASE_DEPARTMENT = 'Purchase';

export function canAccessPr(employee: EmployeeProfile | null): boolean {
  if (!employee) return false;
  if (employee.role === 'Admin' || employee.role === 'Purchase') return true;
  return employee.departmentName === PURCHASE_DEPARTMENT;
}

export function canCreatePr(employee: EmployeeProfile | null): boolean {
  return canAccessPr(employee);
}

export function canEditPr(employee: EmployeeProfile | null, pr?: PurchaseRequestListItem): boolean {
  if (!employee || !canAccessPr(employee)) return false;
  if (employee.role === 'Admin') return true;
  if (pr && pr.status !== 'Draft') return false;
  return true;
}

export function canDeletePr(employee: EmployeeProfile | null, pr?: PurchaseRequestListItem): boolean {
  if (!employee || !canAccessPr(employee)) return false;
  if (employee.role === 'Admin') return true;
  if (pr && pr.status !== 'Draft') return false;
  return true;
}

export function canPrintPr(employee: EmployeeProfile | null): boolean {
  return canAccessPr(employee);
}

export const SIGNOFF_ROLES = ['Requested By', 'Verified By', 'Approved By'] as const;
export type SignoffRole = (typeof SIGNOFF_ROLES)[number];