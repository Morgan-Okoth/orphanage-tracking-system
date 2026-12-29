import { eq, and, or, desc } from 'drizzle-orm';
import { users } from '../db/schema';
import { UserRole, AccountStatus, AuditAction } from '../types';
import { getDb } from '../db/client';
import { toPublicUser } from '../utils/userSanitize';
import { auditLog } from './auditService';
import { Context } from 'hono';
import bcrypt from 'bcryptjs';
import { randomUUID } from 'crypto';

export interface CreateUserData {
  email: string;
  password: string;
  firstName: string;
  lastName: string;
  phone: string;
  role?: UserRole;
}

export interface UpdateUserData {
  firstName?: string;
  lastName?: string;
  phone?: string;
  email?: string;
  role?: UserRole;
}

export interface ApproveUserData {
  approvedById: string;
}

export interface RejectUserData {
  reason: string;
}

export class UserService {
  /**
   * Get all users with optional filtering
   */
  async getAllUsers(
    db: D1Database,
    filters?: {
      role?: UserRole;
      accountStatus?: AccountStatus;
      page?: number;
      limit?: number;
    }
  ) {
    const dbClient = getDb(db);
    const page = filters?.page || 1;
    const limit = filters?.limit || 50;
    const offset = (page - 1) * limit;

    let query = dbClient.select().from(users);

    // Apply filters
    const conditions = [];
    if (filters?.role) {
      conditions.push(eq(users.role, filters.role));
    }
    if (filters?.accountStatus) {
      conditions.push(eq(users.accountStatus, filters.accountStatus));
    }

    if (conditions.length > 0) {
      query = query.where(and(...conditions)) as any;
    }

    // Get total count
    const allUsers = await query.all();
    const total = allUsers.length;

    // Apply pagination
    const paginatedUsers = await query
      .orderBy(desc(users.createdAt))
      .limit(limit)
      .offset(offset)
      .all();

    // Remove password hashes from response
    const sanitizedUsers = paginatedUsers.map((user) => toPublicUser(user));

    return {
      items: sanitizedUsers,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
        hasNext: page * limit < total,
        hasPrev: page > 1,
      },
    };
  }

  /**
   * Get user by ID
   */
  async getUserById(db: D1Database, userId: string) {
    const dbClient = getDb(db);

    const user = await dbClient
      .select()
      .from(users)
      .where(eq(users.id, userId))
      .get();

    if (!user) {
      throw new Error('USER_NOT_FOUND');
    }

    // Remove password hash
    return toPublicUser(user);
  }

  /**
   * Get pending users awaiting approval
   */
  async getPendingUsers(db: D1Database) {
    const dbClient = getDb(db);

    const pendingUsers = await dbClient
      .select()
      .from(users)
      .where(eq(users.accountStatus, AccountStatus.PENDING))
      .orderBy(desc(users.createdAt))
      .all();

    // Remove password hashes
    return pendingUsers.map((user) => toPublicUser(user));
  }

  /**
   * Create a new user (admin only - creates user with ACTIVE status)
   */
  async createUser(
    db: D1Database,
    data: CreateUserData,
    createdById: string,
    c: Context
  ) {
    const dbClient = getDb(db);

    // Check if email already exists
    const emailExists = await dbClient
      .select()
      .from(users)
      .where(eq(users.email, data.email.toLowerCase()))
      .get();

    if (emailExists) {
      throw new Error('EMAIL_ALREADY_EXISTS');
    }

    // Check if phone already exists
    const phoneExists = await dbClient
      .select()
      .from(users)
      .where(eq(users.phone, data.phone))
      .get();

    if (phoneExists) {
      throw new Error('PHONE_ALREADY_EXISTS');
    }

    // Hash password
    const passwordHash = await bcrypt.hash(data.password, 12);

    // Create user with ACTIVE status (admin-created users are pre-approved)
    const userId = randomUUID();
    await dbClient.insert(users).values({
      id: userId,
      email: data.email.toLowerCase(),
      phone: data.phone,
      passwordHash,
      role: data.role || UserRole.STUDENT,
      firstName: data.firstName,
      lastName: data.lastName,
      accountStatus: AccountStatus.ACTIVE,
      isEmailVerified: false,
      isPhoneVerified: false,
      approvedById: createdById,
      approvedAt: new Date(),
    });

    // Log audit event
    await auditLog(
      createdById,
      AuditAction.USER_CREATED,
      'User',
      userId,
      {
        createdUserId: userId,
        createdUserEmail: data.email,
        createdUserRole: data.role || UserRole.STUDENT,
      },
      c
    );

    // Get created user
    const newUser = await this.getUserById(db, userId);

    return newUser;
  }

  /**
   * Update user profile
   */
  async updateUser(
    db: D1Database,
    userId: string,
    data: UpdateUserData,
    c: Context
  ) {
    const dbClient = getDb(db);

    // Check if user exists
    const existingUser = await dbClient
      .select()
      .from(users)
      .where(eq(users.id, userId))
      .get();

    if (!existingUser) {
      throw new Error('USER_NOT_FOUND');
    }

    // Check if email is being changed and if it's already taken
    if (data.email && data.email !== existingUser.email) {
      const emailExists = await dbClient
        .select()
        .from(users)
        .where(eq(users.email, data.email.toLowerCase()))
        .get();

      if (emailExists) {
        throw new Error('EMAIL_ALREADY_EXISTS');
      }
    }

    // Check if phone is being changed and if it's already taken
    if (data.phone && data.phone !== existingUser.phone) {
      const phoneExists = await dbClient
        .select()
        .from(users)
        .where(eq(users.phone, data.phone))
        .get();

      if (phoneExists) {
        throw new Error('PHONE_ALREADY_EXISTS');
      }
    }

    // Update user
    const updateData: any = {
      ...data,
      updatedAt: new Date(),
    };

    if (data.email) {
      updateData.email = data.email.toLowerCase();
      updateData.isEmailVerified = false; // Reset verification if email changes
    }

    if (data.phone) {
      updateData.isPhoneVerified = false; // Reset verification if phone changes
    }

    await dbClient
      .update(users)
      .set(updateData)
      .where(eq(users.id, userId));

    // Get updated user
    const updatedUser = await this.getUserById(db, userId);

    return updatedUser;
  }

  /**
   * Explicit money approval for a student who is already ACTIVE but has no approved_at
   * (accounts that existed before Phase 1). Nothing is approved automatically.
   */
  async confirmApproval(db: D1Database, userId: string, adminId: string, c: Context) {
    const now = Math.floor(Date.now() / 1000);
    const [update] = await db.batch([
      db
        .prepare(
          `UPDATE users SET approved_at = ?, approved_by_id = ?, updated_at = ?
           WHERE id = ? AND role = 'STUDENT' AND account_status = 'ACTIVE' AND approved_at IS NULL`
        )
        .bind(now, adminId, now, userId),
      db
        .prepare(
          `INSERT INTO audit_logs (id, user_id, action, resource_type, resource_id, metadata, ip_address, user_agent, timestamp)
           SELECT ?, ?, 'USER_APPROVED', 'User', ?, '{"confirmation":true}', ?, ?, ? WHERE changes() = 1`
        )
        .bind(
          randomUUID(),
          adminId,
          userId,
          c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'unknown',
          c.req.header('user-agent') || 'unknown',
          now
        ),
    ]);
    if (update.meta.changes !== 1) {
      const user = await this.getUserById(db, userId); // throws USER_NOT_FOUND
      if (user.role !== UserRole.STUDENT) throw new Error('NOT_A_STUDENT');
      if (user.accountStatus !== AccountStatus.ACTIVE) throw new Error('USER_NOT_ACTIVE');
      throw new Error('ALREADY_APPROVED');
    }
    return this.getUserById(db, userId);
  }

  /**
   * Approve pending user account
   */
  async approveUser(
    db: D1Database,
    userId: string,
    approvedById: string,
    c: Context
  ) {
    const dbClient = getDb(db);

    // Check if user exists and is pending
    const user = await dbClient
      .select()
      .from(users)
      .where(eq(users.id, userId))
      .get();

    if (!user) {
      throw new Error('USER_NOT_FOUND');
    }

    if (user.accountStatus !== AccountStatus.PENDING) {
      throw new Error('USER_NOT_PENDING');
    }

    // Update user status to ACTIVE
    await dbClient
      .update(users)
      .set({
        accountStatus: AccountStatus.ACTIVE,
        approvedById,
        approvedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(users.id, userId));

    // Log audit event
    await auditLog(
      approvedById,
      AuditAction.USER_APPROVED,
      'User',
      userId,
      {
        approvedUserId: userId,
        approvedUserEmail: user.email,
        approvedUserRole: user.role,
      },
      c
    );

    // Get updated user
    const updatedUser = await this.getUserById(db, userId);

    return updatedUser;
  }

  /**
   * Reject pending user account
   */
  async rejectUser(
    db: D1Database,
    userId: string,
    reason: string,
    rejectedById: string,
    c: Context
  ) {
    const dbClient = getDb(db);

    // Check if user exists and is pending
    const user = await dbClient
      .select()
      .from(users)
      .where(eq(users.id, userId))
      .get();

    if (!user) {
      throw new Error('USER_NOT_FOUND');
    }

    if (user.accountStatus !== AccountStatus.PENDING) {
      throw new Error('USER_NOT_PENDING');
    }

    // Update user status to REJECTED
    await dbClient
      .update(users)
      .set({
        accountStatus: AccountStatus.REJECTED,
        updatedAt: new Date(),
      })
      .where(eq(users.id, userId));

    // Log audit event
    await auditLog(
      rejectedById,
      AuditAction.USER_DEACTIVATED,
      'User',
      userId,
      {
        rejectedUserId: userId,
        rejectedUserEmail: user.email,
        rejectedUserRole: user.role,
        reason,
      },
      c
    );

    // Get updated user
    const updatedUser = await this.getUserById(db, userId);

    return updatedUser;
  }

  /**
   * Deactivate user account (soft delete)
   */
  async deactivateUser(
    db: D1Database,
    userId: string,
    deactivatedById: string,
    c: Context
  ) {
    const dbClient = getDb(db);

    // Check if user exists
    const user = await dbClient
      .select()
      .from(users)
      .where(eq(users.id, userId))
      .get();

    if (!user) {
      throw new Error('USER_NOT_FOUND');
    }

    if (user.accountStatus === AccountStatus.DEACTIVATED) {
      throw new Error('USER_ALREADY_DEACTIVATED');
    }

    // Update user status to DEACTIVATED
    await dbClient
      .update(users)
      .set({
        accountStatus: AccountStatus.DEACTIVATED,
        updatedAt: new Date(),
      })
      .where(eq(users.id, userId));

    // Log audit event
    await auditLog(
      deactivatedById,
      AuditAction.USER_DEACTIVATED,
      'User',
      userId,
      {
        deactivatedUserId: userId,
        deactivatedUserEmail: user.email,
        deactivatedUserRole: user.role,
      },
      c
    );

    // Get updated user
    const updatedUser = await this.getUserById(db, userId);

    return updatedUser;
  }

  /**
   * Reactivate deactivated user account
   */
  async reactivateUser(
    db: D1Database,
    userId: string,
    reactivatedById: string,
    c: Context
  ) {
    const dbClient = getDb(db);

    // Check if user exists and is deactivated
    const user = await dbClient
      .select()
      .from(users)
      .where(eq(users.id, userId))
      .get();

    if (!user) {
      throw new Error('USER_NOT_FOUND');
    }

    if (user.accountStatus !== AccountStatus.DEACTIVATED) {
      throw new Error('USER_NOT_DEACTIVATED');
    }

    // Update user status to ACTIVE
    await dbClient
      .update(users)
      .set({
        accountStatus: AccountStatus.ACTIVE,
        updatedAt: new Date(),
      })
      .where(eq(users.id, userId));

    // Log audit event
    await auditLog(
      reactivatedById,
      AuditAction.USER_APPROVED,
      'User',
      userId,
      {
        reactivatedUserId: userId,
        reactivatedUserEmail: user.email,
        reactivatedUserRole: user.role,
      },
      c
    );

    // Get updated user
    const updatedUser = await this.getUserById(db, userId);

    return updatedUser;
  }
}
