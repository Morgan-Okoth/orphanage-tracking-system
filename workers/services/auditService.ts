import { Context } from 'hono';
import { auditLogs } from '../db/schema';
import { AuditAction } from '../types';
import { getDb } from '../db/client';
import type { RequestMeta } from '../utils/domainError';

/** Client IP and user agent for audit rows. */
export function requestMeta(c: Context): RequestMeta {
  return {
    ipAddress: c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'unknown',
    userAgent: c.req.header('user-agent') || 'unknown',
  };
}

/**
 * Build an audit insert as a prepared statement so it can join a D1 batch and
 * commit (or roll back) together with the change it records.
 */
export function auditStatement(
  db: D1Database,
  userId: string | null,
  action: AuditAction,
  resourceType: string,
  resourceId: string | null,
  metadata: Record<string, unknown>,
  meta: RequestMeta,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO audit_logs (id, user_id, action, resource_type, resource_id, metadata, ip_address, user_agent, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      crypto.randomUUID(),
      userId,
      action,
      resourceType,
      resourceId,
      JSON.stringify(metadata),
      meta.ipAddress,
      meta.userAgent,
      nowSeconds
    );
}

/** Best-effort audit write outside a batch (used for denials and failed attempts). */
export async function auditBestEffort(
  db: D1Database,
  userId: string | null,
  action: AuditAction,
  resourceType: string,
  resourceId: string | null,
  metadata: Record<string, unknown>,
  meta: RequestMeta
): Promise<void> {
  try {
    await auditStatement(db, userId, action, resourceType, resourceId, metadata, meta).run();
  } catch (error) {
    console.error('Audit logging failed:', error);
  }
}

/**
 * Log an audit event
 * Creates an immutable audit log entry for accountability
 */
export async function auditLog(
  userId: string | null,
  action: AuditAction,
  resourceType: string,
  resourceId: string | null,
  metadata: Record<string, any>,
  c: Context
): Promise<void> {
  try {
    const db = getDb(c.env.DB);

    // Get IP address and user agent from request
    const ipAddress = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'unknown';
    const userAgent = c.req.header('user-agent') || 'unknown';

    // Create audit log entry
    await db.insert(auditLogs).values({
      id: crypto.randomUUID(),
      userId,
      action,
      resourceType,
      resourceId,
      metadata: JSON.stringify(metadata),
      ipAddress,
      userAgent,
      timestamp: new Date(),
    });
  } catch (error) {
    // Log error but don't throw - audit logging should not break the main flow
    console.error('Audit logging failed:', error);
  }
}
