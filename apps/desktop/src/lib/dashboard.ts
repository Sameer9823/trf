import type { DashboardPayload, DashboardResult, MonthlyDashboardPayload, MonthlyDashboardResult } from '@trf/shared';
import { MESSAGES } from '@trf/shared';
import { messageOf } from './api';

/**
 * The dashboard has no filters of its own: every figure already reflects the
 * signed-in role's scope. Clicking a card hands the matching filter to the list.
 */
export async function loadDashboard(): Promise<DashboardResult> {
  const res = await window.trf.request<DashboardPayload>({ method: 'GET', path: '/api/dashboard' });
  if (!res.ok || !res.data) {
    return { ok: false, message: messageOf(res.data, MESSAGES.SERVER_UNAVAILABLE) };
  }
  return { ok: true, data: res.data };
}

export async function loadMonthlyDashboard(month: string, employeeId?: number): Promise<MonthlyDashboardResult> {
  const params = new URLSearchParams({ month });
  if (employeeId) params.set('employeeId', String(employeeId));
  const res = await window.trf.request<MonthlyDashboardPayload>({ method: 'GET', path: `/api/dashboard/monthly?${params.toString()}` });
  if (!res.ok || !res.data) {
    return { ok: false, message: messageOf(res.data, MESSAGES.SERVER_UNAVAILABLE) };
  }
  // Server now returns payload directly (not wrapped in { ok: true, data: ... })
  const payload = res.data as unknown as MonthlyDashboardPayload;
  if (!payload || !Array.isArray(payload.employees)) {
    return { ok: false, message: 'Invalid monthly performance response from server.' };
  }
  return { ok: true, data: payload };
}

/** The list URL a card opens, using the same query shape the list endpoint reads. */
export function cardLink(page: string, filters: Record<string, string | number | boolean>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value === '' || value === false) continue;
    params.set(key, String(value));
  }
  const query = params.toString();
  return query ? `#/${page}?${query}` : `#/${page}`;
}