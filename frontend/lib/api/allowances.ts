import { apiClient } from './client';
import { ApiResponse } from '../types/api';

export type PayoutStatus = 'QUEUED' | 'AWAITING_FUNDS' | 'PROCESSING' | 'PAID' | 'FAILED';

export interface StudentSummary {
  approved: boolean;
  allowance: { id: string; status: 'ACTIVE' | 'PAUSED'; pauseReason: string | null; startPeriod: string } | null;
  balanceCents: number;
  period: string;
  window: { startDay: number; endDay: number; open: boolean };
  withdrawalThisMonth: { id: string; period: string; amount_cents: number; status: string } | null;
  payoutNumber: { phone: string | null; verified: boolean };
  pin: { set: boolean; locked: boolean };
  canWithdraw: boolean;
}

export interface WithdrawalRow {
  id: string;
  period: string;
  amount_cents: number;
  status: string;
  payout_reference: string;
  created_at: number;
  payout_status: PayoutStatus | null;
  simulated: number | null;
  paid_at: number | null;
  last_error: string | null;
}

export interface PayoutRow {
  id: string;
  kind: 'UPKEEP' | 'MEDICAL' | 'FEES';
  student_id: string;
  first_name: string;
  last_name: string;
  amount_cents: number;
  fee_cents: number | null;
  reference: string;
  status: PayoutStatus;
  simulated: number;
  attempts: number;
  last_error: string | null;
  created_at: number;
  paid_at: number | null;
}

export interface WithdrawResult {
  withdrawal: { id: string; amount_cents: number; period: string; status: string };
  payout: PayoutRow | null;
  payoutsDisabledReason: string | null;
}

export interface AdminStudentRow {
  id: string;
  first_name: string;
  last_name: string;
  email: string;
  account_status: 'PENDING' | 'ACTIVE' | 'DEACTIVATED' | 'REJECTED';
  approved: boolean;
  payout_phone: string | null;
  payout_verified: boolean;
  pin_set: boolean;
  pin_locked: boolean;
  allowance_id: string | null;
  allowance_status: 'ACTIVE' | 'PAUSED' | null;
  pause_reason: string | null;
  balance_cents: number | null;
}

export interface AllowanceSettings {
  upkeepMonthlyCents: number;
  upkeepMonthlyKes: number;
  windowStartDay: number;
  windowEndDay: number;
}

export interface Funding {
  provider: string | null;
  simulated: boolean;
  payoutsDisabledReason: string | null;
  balanceCents: number | null;
  queuedCents: number;
  awaitingFundsCount: number;
  processingCount: number;
  upkeepDueThisMonthCents: number;
  upkeepStudentsWithBalance: number;
  shortfallNowCents: number | null;
  shortfallMonthCents: number | null;
  level: 'OK' | 'LOW' | 'SHORTFALL' | 'DISABLED';
}

export interface DemoStatus {
  demo: boolean;
  simulatedPayments?: boolean;
  now?: string;
  nairobiDay?: number;
  period?: string;
}

const r = <T>(p: Promise<ApiResponse<T>>) => p.then((res) => res.data as T);

export const allowancesApi = {
  // Student
  summary: () => r(apiClient.get<ApiResponse<StudentSummary>>('/allowances/me')),
  withdrawals: () => r(apiClient.get<ApiResponse<WithdrawalRow[]>>('/allowances/me/withdrawals')),
  withdraw: (pin: string) => r(apiClient.post<ApiResponse<WithdrawResult>>('/allowances/me/withdraw', { pin })),
  setPin: (password: string, pin: string) => r(apiClient.post<ApiResponse<{ pinSet: true }>>('/allowances/me/pin', { password, pin })),
  changePin: (currentPin: string, newPin: string) =>
    r(apiClient.put<ApiResponse<{ pinChanged: true }>>('/allowances/me/pin', { currentPin, newPin })),
  setPayoutNumber: (phone: string, pin: string) =>
    r(apiClient.put<ApiResponse<{ phone: string; verified: boolean }>>('/allowances/me/payout-number', { phone, pin })),

  // Admin
  students: () => r(apiClient.get<ApiResponse<AdminStudentRow[]>>('/allowances/students')),
  approveAccount: (id: string) => r(apiClient.post<ApiResponse<unknown>>(`/users/${id}/approve`, {})),
  confirmApproval: (id: string) => r(apiClient.post<ApiResponse<unknown>>(`/users/${id}/confirm-approval`, {})),
  verifyNumber: (id: string, phone: string) =>
    r(apiClient.post<ApiResponse<unknown>>(`/allowances/students/${id}/payout-number/verify`, { phone })),
  unverifyNumber: (id: string, reason: string) =>
    r(apiClient.post<ApiResponse<unknown>>(`/allowances/students/${id}/payout-number/unverify`, { reason })),
  resetPin: (id: string, reason: string) => r(apiClient.post<ApiResponse<unknown>>(`/allowances/students/${id}/pin/reset`, { reason })),
  createAllowance: (studentId: string) => r(apiClient.post<ApiResponse<unknown>>('/allowances', { studentId })),
  pause: (allowanceId: string, reason: string) => r(apiClient.post<ApiResponse<unknown>>(`/allowances/${allowanceId}/pause`, { reason })),
  resume: (allowanceId: string) => r(apiClient.post<ApiResponse<unknown>>(`/allowances/${allowanceId}/resume`, {})),
  settings: () => r(apiClient.get<ApiResponse<AllowanceSettings>>('/allowances/settings')),
  updateSettings: (s: { upkeepMonthlyKes?: number; windowStartDay?: number; windowEndDay?: number }) =>
    r(apiClient.put<ApiResponse<AllowanceSettings>>('/allowances/settings', s)),

  payouts: (status?: PayoutStatus) => r(apiClient.get<ApiResponse<PayoutRow[]>>(`/payouts${status ? `?status=${status}` : ''}`)),
  funding: () => r(apiClient.get<ApiResponse<Funding>>('/payouts/funding')),
  processQueue: () => r(apiClient.post<ApiResponse<Record<string, unknown>>>('/payouts/process', {})),
  reconcile: (id: string) => r(apiClient.post<ApiResponse<unknown>>(`/payouts/${id}/reconcile`, {})),

  // Local demo only (404 elsewhere)
  demoStatus: () => r(apiClient.get<ApiResponse<DemoStatus>>('/demo/status')),
  setDemoDate: (date: string, time?: string) => r(apiClient.put<ApiResponse<DemoStatus>>('/demo/clock', { date, time })),
  resetDemoClock: () => r(apiClient.put<ApiResponse<DemoStatus>>('/demo/clock', { reset: true })),
  setDemoFloat: (balanceKes: number) => r(apiClient.put<ApiResponse<unknown>>('/demo/float', { balanceKes })),
};

/** Money data is never kept: refetch every time, drop as soon as the screen closes. */
export const NO_CACHE = { staleTime: 0, gcTime: 0, refetchOnWindowFocus: true, retry: false } as const;
