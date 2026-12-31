import { apiClient } from './client';
import { ApiResponse } from '../types/api';
import type { PayoutStatus, PayoutRow } from './allowances';

export type SupportKind = 'MEDICAL' | 'FEES';
export type SupportStatus = 'SUBMITTED' | 'APPROVED' | 'REJECTED' | 'PAID' | 'PAYOUT_FAILED' | 'CANCELLED';
export type ReceiptStatus = 'NOT_DUE' | 'DUE' | 'SUBMITTED' | 'ACCEPTED' | 'REJECTED';

export interface SupportDoc {
  id: string;
  doc_type: 'STATEMENT' | 'RECEIPT';
  file_name: string;
  size_bytes: number;
  review_status: 'PENDING' | 'ACCEPTED' | 'REJECTED';
  review_note: string | null;
  uploaded_at: number;
}

export interface SupportRequestRow {
  id: string;
  kind: SupportKind;
  amount_cents: number;
  reason: string;
  period: string;
  status: SupportStatus;
  over_cap: number;
  decision_note: string | null;
  paid_at: number | null;
  receipt_status: ReceiptStatus;
  receipt_due_at: number | null;
  receipt_overdue: boolean;
  created_at: number;
  payout_status: PayoutStatus | null;
  simulated: number | null;
  documents: SupportDoc[];
}

export interface StudentSupport {
  medical: { capCents: number; usedThisMonthCents: number; period: string };
  feeBlockedBy: string | null;
  requests: SupportRequestRow[];
}

export interface QueueItem {
  type: 'REQUEST' | 'DOCUMENT' | 'RECEIPT_OVERDUE' | 'RECEIPT_DUE';
  id: string;
  first_name: string;
  last_name: string;
  kind: SupportKind;
  amount_cents: number;
  reason?: string;
  created_at?: number;
  // REQUEST
  payout_verified?: boolean;
  needs_statement?: boolean;
  over_cap_now?: boolean;
  cap_cents?: number;
  medical_used_cents?: number;
  // DOCUMENT
  doc_type?: 'STATEMENT' | 'RECEIPT';
  file_name?: string;
  support_request_id?: string;
  duplicate?: boolean;
  duplicate_other_student?: boolean;
  uploaded_at?: number;
  // RECEIPT_*
  receipt_status?: ReceiptStatus;
  receipt_due_at?: number | null;
  paid_at?: number | null;
}

export interface ReviewQueue {
  items: QueueItem[];
  counts: { overdueReceipts: number; documents: number; requests: number };
}

const r = <T>(p: Promise<ApiResponse<T>>) => p.then((res) => res.data as T);

export const supportApi = {
  mine: () => r(apiClient.get<ApiResponse<StudentSupport>>('/support/me')),
  create: (kind: SupportKind, amountKes: number, reason: string) =>
    r(apiClient.post<ApiResponse<SupportRequestRow>>('/support/me', { kind, amountKes, reason })),
  cancel: (id: string) => r(apiClient.post<ApiResponse<SupportRequestRow>>(`/support/me/${id}/cancel`, {})),
  upload: (id: string, docType: 'STATEMENT' | 'RECEIPT', file: File) => {
    const form = new FormData();
    form.set('docType', docType);
    form.set('file', file);
    return r(apiClient.upload<ApiResponse<{ id: string; duplicate: boolean }>>(`/support/me/${id}/documents`, form));
  },
  documentPath: (docId: string) => `/support/documents/${docId}`,

  queue: () => r(apiClient.get<ApiResponse<ReviewQueue>>('/support/queue')),
  approve: (id: string, body: { note?: string; overCapNote?: string }) =>
    r(apiClient.post<ApiResponse<{ request: SupportRequestRow; payout: PayoutRow | null; payoutsDisabledReason: string | null }>>(`/support/${id}/approve`, body)),
  reject: (id: string, reason: string) => r(apiClient.post<ApiResponse<SupportRequestRow>>(`/support/${id}/reject`, { reason })),
  review: (docId: string, decision: 'ACCEPTED' | 'REJECTED', note?: string) =>
    r(apiClient.post<ApiResponse<unknown>>(`/support/documents/${docId}/review`, { decision, note })),
  exportPath: (month: string) => `/exports/monthly?month=${encodeURIComponent(month)}`,
};
