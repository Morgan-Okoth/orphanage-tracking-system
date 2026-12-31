import { AuditAction } from '../types';
import { DomainError, RequestMeta } from '../utils/domainError';
import { nairobiPeriod } from '../utils/nairobiTime';
import { auditBestEffort, auditStatement } from './auditService';
import { AllowanceService } from './allowanceService';

/**
 * Medical and fee requests (Part B). Money is integer cents. The server enforces:
 *  - only ACTIVE students explicitly approved by the admin can request;
 *  - MEDICAL: a reason, admin approval, a monthly cap (KSh 4,000 by default). A request that takes the
 *    month over the cap is allowed in but needs a separate, recorded over-cap approval. Receipt due
 *    7 days after payment;
 *  - FEES: a fee statement must be uploaded before approval; paid to the student's verified number;
 *    a new fee request is refused until the previous paid fee has a receipt, and a new fee is not
 *    approved until that receipt is accepted;
 *  - approval queues a payout in the same transaction (no provider call here).
 * Receipts and statements are private: only the student who owns them and the admin can read them.
 */
export type SupportKind = 'MEDICAL' | 'FEES';
export type DocType = 'STATEMENT' | 'RECEIPT';

export interface SupportRow {
  id: string;
  student_id: string;
  kind: SupportKind;
  amount_cents: number;
  reason: string;
  period: string;
  status: 'SUBMITTED' | 'APPROVED' | 'REJECTED' | 'PAID' | 'PAYOUT_FAILED' | 'CANCELLED';
  over_cap: number;
  over_cap_note: string | null;
  decision_note: string | null;
  paid_at: number | null;
  receipt_status: 'NOT_DUE' | 'DUE' | 'SUBMITTED' | 'ACCEPTED' | 'REJECTED';
  receipt_due_at: number | null;
  created_at: number;
  updated_at: number;
}

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_SUPPORT_CENTS = 20_000_000; // KSh 200,000 sanity ceiling
const ALLOWED_TYPES: Record<string, (b: Uint8Array) => boolean> = {
  'application/pdf': (b) => b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46, // %PDF
  'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/png': (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47,
};
const LIVE = `('SUBMITTED', 'APPROVED', 'PAID', 'PAYOUT_FAILED')`;
const sec = (d: Date) => Math.floor(d.getTime() / 1000);

async function sha256Hex(data: ArrayBuffer): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return Array.from(h, (b) => b.toString(16).padStart(2, '0')).join('');
}

function safeFileName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._ -]/g, '_').replace(/^\.+/, '').slice(0, 120).trim();
  return cleaned || 'document';
}

export class SupportService {
  private readonly allowances: AllowanceService;

  constructor(private readonly db: D1Database, private readonly bucket?: R2Bucket) {
    this.allowances = new AllowanceService(db);
  }

  async getCapCents(): Promise<number> {
    const row = await this.db
      .prepare(`SELECT value FROM allowance_settings WHERE key = 'medical_monthly_cap_cents'`)
      .first<{ value: string }>();
    const n = Number(row?.value);
    return Number.isInteger(n) && n > 0 ? n : 400_000;
  }

  async get(id: string): Promise<SupportRow> {
    const row = await this.db.prepare('SELECT * FROM support_requests WHERE id = ?').bind(id).first<SupportRow>();
    if (!row) throw new DomainError('REQUEST_NOT_FOUND', 404, 'Request not found');
    return row;
  }

  /** Medical total for a student in a month, counting requests that are not rejected or cancelled. */
  private async medicalUsedCents(studentId: string, period: string, statuses = LIVE, excludeId = '') {
    const row = await this.db
      .prepare(
        `SELECT COALESCE(SUM(amount_cents), 0) AS s FROM support_requests
         WHERE student_id = ? AND kind = 'MEDICAL' AND period = ? AND status IN ${statuses} AND id != ?`
      )
      .bind(studentId, period, excludeId)
      .first<{ s: number }>();
    return row?.s ?? 0;
  }

  /** The oldest fee that still blocks a new one (no receipt submitted or accepted). */
  private async blockingFee(studentId: string) {
    return this.db
      .prepare(
        `SELECT id, status, receipt_status FROM support_requests
         WHERE student_id = ? AND kind = 'FEES' AND status IN ${LIVE}
           AND receipt_status NOT IN ('SUBMITTED', 'ACCEPTED')
         ORDER BY created_at LIMIT 1`
      )
      .bind(studentId)
      .first<{ id: string; status: string; receipt_status: string }>();
  }

  // ─── Student ──────────────────────────────────────────────────────────────

  async create(studentId: string, kind: SupportKind, amountCents: number, reason: string, meta: RequestMeta, now = new Date()) {
    await this.allowances.assertEligibleStudent(studentId);
    if (!Number.isInteger(amountCents) || amountCents <= 0 || amountCents > MAX_SUPPORT_CENTS) {
      throw new DomainError('INVALID_AMOUNT', 400, 'Amount must be a whole number of shillings up to KSh 200,000');
    }
    const text = (reason ?? '').trim();
    if (text.length < 10) throw new DomainError('REASON_REQUIRED', 400, 'Please explain the request (at least 10 characters)');

    const period = nairobiPeriod(now);
    let overCap = 0;
    let capInfo: Record<string, number> | undefined;
    if (kind === 'MEDICAL') {
      const cap = await this.getCapCents();
      const used = await this.medicalUsedCents(studentId, period);
      overCap = used + amountCents > cap ? 1 : 0;
      capInfo = { capCents: cap, usedCents: used };
    } else {
      const blocking = await this.blockingFee(studentId);
      if (blocking) {
        throw new DomainError(
          'FEE_RECEIPT_REQUIRED',
          409,
          blocking.status === 'PAID'
            ? 'Upload the receipt for your last fee payment before requesting the next one'
            : 'You already have a fee request in progress',
          { blockingRequestId: blocking.id }
        );
      }
    }

    const id = crypto.randomUUID();
    const t = sec(now);
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO support_requests (id, student_id, kind, amount_cents, reason, period, status, over_cap, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'SUBMITTED', ?, ?, ?)`
        )
        .bind(id, studentId, kind, amountCents, text.slice(0, 1000), period, overCap, t, t),
      auditStatement(this.db, studentId, AuditAction.SUPPORT_REQUESTED, 'SupportRequest', id, { kind, amountCents, overCap: !!overCap }, meta, t),
    ]);
    return { ...(await this.get(id)), cap: capInfo };
  }

  async cancel(studentId: string, id: string, meta: RequestMeta, now = new Date()) {
    const t = sec(now);
    const [u] = await this.db.batch([
      this.db
        .prepare(`UPDATE support_requests SET status = 'CANCELLED', updated_at = ? WHERE id = ? AND student_id = ? AND status = 'SUBMITTED'`)
        .bind(t, id, studentId),
      this.db
        .prepare(
          `INSERT INTO audit_logs (id, user_id, action, resource_type, resource_id, metadata, ip_address, user_agent, timestamp)
           SELECT ?, ?, 'SUPPORT_CANCELLED', 'SupportRequest', ?, '{}', ?, ?, ? WHERE changes() = 1`
        )
        .bind(crypto.randomUUID(), studentId, id, meta.ipAddress, meta.userAgent, t),
    ]);
    if (u.meta.changes !== 1) throw new DomainError('CANNOT_CANCEL', 409, 'Only a request that is still waiting can be cancelled');
    return this.get(id);
  }

  /** The student's own requests with their documents (metadata only). */
  async listForStudent(studentId: string, now = new Date()) {
    const reqs = await this.db
      .prepare(
        `SELECT r.*, p.status AS payout_status, p.simulated, p.last_error AS payout_error
         FROM support_requests r
         LEFT JOIN payouts p ON p.kind = r.kind AND p.source_id = r.id
           AND p.rowid = (SELECT MAX(rowid) FROM payouts WHERE kind = r.kind AND source_id = r.id)
         WHERE r.student_id = ? ORDER BY r.created_at DESC, r.rowid DESC`
      )
      .bind(studentId)
      .all<SupportRow & { payout_status: string | null; simulated: number | null; payout_error: string | null }>();
    const docs = await this.db
      .prepare(
        `SELECT id, support_request_id, doc_type, file_name, size_bytes, review_status, review_note, uploaded_at
         FROM support_documents WHERE student_id = ? ORDER BY uploaded_at`
      )
      .bind(studentId)
      .all<{ support_request_id: string }>();
    const t = sec(now);
    const cap = await this.getCapCents();
    const period = nairobiPeriod(now);
    const used = await this.medicalUsedCents(studentId, period);
    return {
      medical: { capCents: cap, usedThisMonthCents: used, period },
      feeBlockedBy: (await this.blockingFee(studentId))?.id ?? null,
      requests: (reqs.results ?? []).map((r) => ({
        ...r,
        receipt_overdue: r.receipt_due_at !== null && r.receipt_due_at < t && ['DUE', 'REJECTED'].includes(r.receipt_status),
        documents: (docs.results ?? []).filter((d) => d.support_request_id === r.id),
      })),
    };
  }

  // ─── Documents (private) ──────────────────────────────────────────────────

  async upload(
    studentId: string,
    requestId: string,
    docType: DocType,
    file: { name: string; type: string; size: number; data: ArrayBuffer },
    meta: RequestMeta,
    now = new Date()
  ) {
    if (!this.bucket) throw new DomainError('STORAGE_UNAVAILABLE', 400, 'File storage is not available');
    const req = await this.get(requestId);
    if (req.student_id !== studentId) throw new DomainError('REQUEST_NOT_FOUND', 404, 'Request not found');
    if (docType === 'STATEMENT') {
      if (req.kind !== 'FEES') throw new DomainError('WRONG_DOCUMENT', 400, 'Statements are for fee requests');
      if (req.status !== 'SUBMITTED') throw new DomainError('WRONG_STAGE', 409, 'The statement is uploaded before approval');
    } else {
      if (req.status !== 'PAID') throw new DomainError('WRONG_STAGE', 409, 'A receipt is uploaded after the payment');
      if (req.receipt_status === 'ACCEPTED') throw new DomainError('RECEIPT_ALREADY_ACCEPTED', 409, 'The receipt has already been accepted');
    }
    if (file.size <= 0 || file.size > MAX_FILE_BYTES || file.data.byteLength > MAX_FILE_BYTES) {
      throw new DomainError('FILE_TOO_LARGE', 400, 'Files must be smaller than 10 MB');
    }
    const type = file.type === 'image/jpg' ? 'image/jpeg' : file.type;
    const bytes = new Uint8Array(file.data.slice(0, 8));
    if (!ALLOWED_TYPES[type] || !ALLOWED_TYPES[type](bytes)) {
      throw new DomainError('FILE_TYPE', 400, 'Upload a PDF, JPG or PNG file');
    }

    const sha = await sha256Hex(file.data);
    const dup = await this.db
      .prepare('SELECT id FROM support_documents WHERE sha256 = ? ORDER BY uploaded_at LIMIT 1')
      .bind(sha)
      .first<{ id: string }>();
    const id = crypto.randomUUID();
    const key = `support/${studentId}/${requestId}/${id}`; // no user text in the key
    const t = sec(now);

    await this.bucket.put(key, file.data, {
      httpMetadata: { contentType: type },
      customMetadata: { studentId, requestId, docType },
    });
    try {
      await this.db.batch([
        this.db
          .prepare(
            `INSERT INTO support_documents (id, support_request_id, student_id, doc_type, r2_key, file_name, content_type, size_bytes, sha256, duplicate_of_id, uploaded_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(id, requestId, studentId, docType, key, safeFileName(file.name), type, file.size, sha, dup?.id ?? null, t),
        this.db
          .prepare(
            `UPDATE support_requests SET receipt_status = 'SUBMITTED', updated_at = ?
             WHERE id = ? AND ? = 'RECEIPT' AND status = 'PAID' AND receipt_status IN ('DUE', 'REJECTED', 'SUBMITTED')`
          )
          .bind(t, requestId, docType),
        auditStatement(this.db, studentId, AuditAction.SUPPORT_DOCUMENT_UPLOADED, 'SupportDocument', id,
          { requestId, docType, duplicateOf: dup?.id ?? null }, meta, t),
      ]);
    } catch (error) {
      await this.bucket.delete(key).catch(() => {});
      throw error;
    }
    return { id, docType, duplicate: !!dup, duplicateOfId: dup?.id ?? null };
  }

  /** Returns the file only to its owner or an admin. Every read is audited. */
  async download(viewer: { userId: string; isAdmin: boolean }, docId: string, meta: RequestMeta) {
    if (!this.bucket) throw new DomainError('STORAGE_UNAVAILABLE', 400, 'File storage is not available');
    const doc = await this.db
      .prepare('SELECT id, student_id, r2_key, file_name, content_type FROM support_documents WHERE id = ?')
      .bind(docId)
      .first<{ id: string; student_id: string; r2_key: string; file_name: string; content_type: string }>();
    if (!doc || (!viewer.isAdmin && doc.student_id !== viewer.userId)) {
      throw new DomainError('DOCUMENT_NOT_FOUND', 404, 'Document not found');
    }
    const obj = await this.bucket.get(doc.r2_key);
    if (!obj) throw new DomainError('DOCUMENT_NOT_FOUND', 404, 'Document not found');
    await auditBestEffort(this.db, viewer.userId, AuditAction.SUPPORT_DOCUMENT_ACCESSED, 'SupportDocument', doc.id, {}, meta);
    return { body: obj.body, contentType: doc.content_type, fileName: doc.file_name };
  }

  // ─── Admin ────────────────────────────────────────────────────────────────

  /**
   * Approve and queue the payout, in one transaction. Rules are re-checked inside the UPDATE itself,
   * so two approvals at once cannot both fit under the medical cap.
   */
  async approve(adminId: string, id: string, opts: { note?: string; overCapNote?: string }, meta: RequestMeta, now = new Date()) {
    const req = await this.get(id);
    if (req.status !== 'SUBMITTED') throw new DomainError('NOT_PENDING', 409, 'This request has already been decided');
    await this.allowances.assertEligibleStudent(req.student_id);
    const t = sec(now);
    const cap = await this.getCapCents();
    const overCapNote = opts.overCapNote?.trim() || null;

    if (req.kind === 'FEES') {
      const statement = await this.db
        .prepare(`SELECT id FROM support_documents WHERE support_request_id = ? AND doc_type = 'STATEMENT' AND review_status != 'REJECTED' LIMIT 1`)
        .bind(id)
        .first();
      if (!statement) throw new DomainError('STATEMENT_REQUIRED', 409, 'The student must upload a fee statement first');
      const previous = await this.db
        .prepare(
          `SELECT id FROM support_requests WHERE student_id = ? AND kind = 'FEES' AND id != ?
             AND status IN ('PAID', 'APPROVED', 'PAYOUT_FAILED') AND receipt_status != 'ACCEPTED' LIMIT 1`
        )
        .bind(req.student_id, id)
        .first<{ id: string }>();
      if (previous) {
        throw new DomainError('PREVIOUS_FEE_RECEIPT', 409, 'Accept the receipt for the previous fee payment first', { previousRequestId: previous.id });
      }
    } else {
      const used = await this.medicalUsedCents(req.student_id, req.period, `('APPROVED', 'PAID')`, id);
      if (used + req.amount_cents > cap && (!overCapNote || overCapNote.length < 5)) {
        throw new DomainError('OVER_CAP_APPROVAL_REQUIRED', 409, 'This takes the student over the monthly medical limit. A separate over-limit approval with a note is needed.', {
          capCents: cap,
          usedCents: used,
          amountCents: req.amount_cents,
        });
      }
    }

    const payoutId = crypto.randomUUID();
    const reference = `${req.kind === 'MEDICAL' ? 'med' : 'fee'}-${id}`;
    const [update] = await this.db.batch([
      this.db
        .prepare(
          `UPDATE support_requests SET status = 'APPROVED', decided_by_id = ?1, decided_at = ?2, decision_note = ?3, updated_at = ?2,
             over_cap_note = CASE WHEN ?4 IS NOT NULL AND kind = 'MEDICAL' THEN ?4 ELSE over_cap_note END,
             over_cap_approved_by_id = CASE WHEN ?4 IS NOT NULL AND kind = 'MEDICAL' THEN ?1 ELSE over_cap_approved_by_id END,
             over_cap_approved_at = CASE WHEN ?4 IS NOT NULL AND kind = 'MEDICAL' THEN ?2 ELSE over_cap_approved_at END
           WHERE id = ?5 AND status = 'SUBMITTED'
             AND (kind != 'MEDICAL' OR ?4 IS NOT NULL OR amount_cents + (
                   SELECT COALESCE(SUM(o.amount_cents), 0) FROM support_requests o
                   WHERE o.student_id = support_requests.student_id AND o.kind = 'MEDICAL' AND o.period = support_requests.period
                     AND o.status IN ('APPROVED', 'PAID') AND o.id != support_requests.id) <= ?6)
             AND EXISTS (SELECT 1 FROM users u WHERE u.id = support_requests.student_id AND u.role = 'STUDENT'
                   AND u.account_status = 'ACTIVE' AND u.approved_at IS NOT NULL
                   AND u.payout_phone IS NOT NULL AND u.payout_phone_verified_at IS NOT NULL)`
        )
        .bind(adminId, t, opts.note?.trim() || null, overCapNote, id, cap),
      this.db
        .prepare(
          `INSERT INTO payouts (id, kind, source_id, student_id, amount_cents, phone, reference, status, created_at, updated_at)
           SELECT ?, r.kind, r.id, r.student_id, r.amount_cents, u.payout_phone, ?, 'QUEUED', ?, ?
           FROM support_requests r JOIN users u ON u.id = r.student_id
           WHERE r.id = ? AND r.status = 'APPROVED' AND changes() = 1`
        )
        .bind(payoutId, reference, t, t, id),
      this.db
        .prepare(
          `INSERT INTO audit_logs (id, user_id, action, resource_type, resource_id, metadata, ip_address, user_agent, timestamp)
           SELECT ?, ?, 'SUPPORT_APPROVED', 'SupportRequest', source_id,
                  json_object('kind', kind, 'amountCents', amount_cents, 'overCapNote', ?, 'payoutId', id), ?, ?, ?
           FROM payouts WHERE id = ?`
        )
        .bind(crypto.randomUUID(), adminId, overCapNote, meta.ipAddress, meta.userAgent, t, payoutId),
    ]);
    if (update.meta.changes !== 1) {
      const fresh = await this.get(id);
      if (fresh.status !== 'SUBMITTED') throw new DomainError('NOT_PENDING', 409, 'This request has already been decided');
      const student = await this.db
        .prepare('SELECT payout_phone, payout_phone_verified_at FROM users WHERE id = ?')
        .bind(fresh.student_id)
        .first<{ payout_phone: string | null; payout_phone_verified_at: number | null }>();
      if (!student?.payout_phone || !student.payout_phone_verified_at) {
        throw new DomainError('PAYOUT_NUMBER_NOT_VERIFIED', 409, "Verify the student's payout number first");
      }
      throw new DomainError('OVER_CAP_APPROVAL_REQUIRED', 409, 'Another approval used up the monthly medical limit. A separate over-limit approval is needed.', {
        capCents: cap,
      });
    }
    return { request: await this.get(id), payoutId };
  }

  async reject(adminId: string, id: string, note: string, meta: RequestMeta, now = new Date()) {
    if (!note || note.trim().length < 3) throw new DomainError('REASON_REQUIRED', 400, 'A reason is required');
    const t = sec(now);
    const [u] = await this.db.batch([
      this.db
        .prepare(
          `UPDATE support_requests SET status = 'REJECTED', decided_by_id = ?, decided_at = ?, decision_note = ?, updated_at = ?
           WHERE id = ? AND status = 'SUBMITTED'`
        )
        .bind(adminId, t, note.trim(), t, id),
      this.db
        .prepare(
          `INSERT INTO audit_logs (id, user_id, action, resource_type, resource_id, metadata, ip_address, user_agent, timestamp)
           SELECT ?, ?, 'SUPPORT_REJECTED', 'SupportRequest', ?, ?, ?, ?, ? WHERE changes() = 1`
        )
        .bind(crypto.randomUUID(), adminId, id, JSON.stringify({ note: note.trim() }), meta.ipAddress, meta.userAgent, t),
    ]);
    if (u.meta.changes !== 1) throw new DomainError('NOT_PENDING', 409, 'This request has already been decided');
    return this.get(id);
  }

  /** Accept or reject a statement or receipt. A rejected receipt is still owed. */
  async reviewDocument(adminId: string, docId: string, decision: 'ACCEPTED' | 'REJECTED', note: string | undefined, meta: RequestMeta, now = new Date()) {
    if (decision === 'REJECTED' && (!note || note.trim().length < 3)) throw new DomainError('REASON_REQUIRED', 400, 'Say why the document is rejected');
    const doc = await this.db
      .prepare('SELECT id, support_request_id, doc_type, review_status FROM support_documents WHERE id = ?')
      .bind(docId)
      .first<{ id: string; support_request_id: string; doc_type: DocType; review_status: string }>();
    if (!doc) throw new DomainError('DOCUMENT_NOT_FOUND', 404, 'Document not found');
    const t = sec(now);
    const [u] = await this.db.batch([
      this.db
        .prepare(
          `UPDATE support_documents SET review_status = ?, review_note = ?, reviewed_by_id = ?, reviewed_at = ?
           WHERE id = ? AND review_status = 'PENDING'`
        )
        .bind(decision, note?.trim() || null, adminId, t, docId),
      this.db
        .prepare(
          `UPDATE support_requests SET receipt_status = ?, updated_at = ?
           WHERE id = ? AND ? = 'RECEIPT' AND status = 'PAID' AND changes() = 1`
        )
        .bind(decision, t, doc.support_request_id, doc.doc_type),
      auditStatement(this.db, adminId, decision === 'ACCEPTED' ? AuditAction.RECEIPT_ACCEPTED : AuditAction.RECEIPT_REJECTED,
        'SupportDocument', docId, { docType: doc.doc_type, requestId: doc.support_request_id, note: note?.trim() || null }, meta, t),
    ]);
    if (u.meta.changes !== 1) throw new DomainError('ALREADY_REVIEWED', 409, 'This document has already been reviewed');
    return { id: docId, review_status: decision };
  }

  /**
   * One queue for the admin. Order: overdue receipts, then documents waiting for review
   * (possible duplicates first), then requests waiting for a decision, then receipts not yet due.
   */
  async reviewQueue(now = new Date()) {
    const t = sec(now);
    const cap = await this.getCapCents();
    const reqs = await this.db
      .prepare(
        `SELECT r.*, u.first_name, u.last_name,
           (u.payout_phone IS NOT NULL AND u.payout_phone_verified_at IS NOT NULL) AS payout_verified,
           (SELECT COUNT(*) FROM support_documents d WHERE d.support_request_id = r.id AND d.doc_type = 'STATEMENT' AND d.review_status != 'REJECTED') AS statements,
           (SELECT COALESCE(SUM(o.amount_cents), 0) FROM support_requests o WHERE o.student_id = r.student_id AND o.kind = 'MEDICAL'
              AND o.period = r.period AND o.status IN ('APPROVED', 'PAID') AND o.id != r.id) AS medical_used_cents
         FROM support_requests r JOIN users u ON u.id = r.student_id
         WHERE r.status = 'SUBMITTED' OR (r.status = 'PAID' AND r.receipt_status IN ('DUE', 'REJECTED'))`
      )
      .all<Record<string, any>>();
    const docs = await this.db
      .prepare(
        `SELECT d.id, d.support_request_id, d.doc_type, d.file_name, d.content_type, d.size_bytes, d.duplicate_of_id, d.uploaded_at,
                r.kind, r.amount_cents, r.student_id, u.first_name, u.last_name,
                dup.student_id AS duplicate_student_id
         FROM support_documents d
         JOIN support_requests r ON r.id = d.support_request_id
         JOIN users u ON u.id = d.student_id
         LEFT JOIN support_documents dup ON dup.id = d.duplicate_of_id
         WHERE d.review_status = 'PENDING'`
      )
      .all<Record<string, any>>();

    const items: Array<Record<string, any>> = [];
    for (const r of reqs.results ?? []) {
      if (r.status === 'SUBMITTED') {
        const wouldUse = r.medical_used_cents + r.amount_cents;
        items.push({
          type: 'REQUEST', priority: 3, sortAt: r.created_at, ...r,
          payout_verified: !!r.payout_verified,
          needs_statement: r.kind === 'FEES' && r.statements === 0,
          over_cap_now: r.kind === 'MEDICAL' && wouldUse > cap,
          cap_cents: cap,
        });
      } else {
        const overdue = r.receipt_due_at !== null && r.receipt_due_at < t;
        items.push({ type: overdue ? 'RECEIPT_OVERDUE' : 'RECEIPT_DUE', priority: overdue ? 1 : 4, sortAt: r.receipt_due_at ?? r.paid_at, ...r });
      }
    }
    for (const d of docs.results ?? []) {
      items.push({ type: 'DOCUMENT', priority: d.duplicate_of_id ? 2 : 2.5, sortAt: d.uploaded_at, ...d, duplicate: !!d.duplicate_of_id,
        duplicate_other_student: !!d.duplicate_of_id && d.duplicate_student_id !== d.student_id });
    }
    items.sort((a, b) => a.priority - b.priority || (a.sortAt ?? 0) - (b.sortAt ?? 0));
    return {
      items: items.map(({ priority: _p, sortAt: _s, ...rest }) => rest),
      counts: {
        overdueReceipts: items.filter((i) => i.type === 'RECEIPT_OVERDUE').length,
        documents: items.filter((i) => i.type === 'DOCUMENT').length,
        requests: items.filter((i) => i.type === 'REQUEST').length,
      },
    };
  }
}
