import crypto from 'crypto';
import type Database from 'better-sqlite3';
import type { MemberPreferences, MemberRole } from '../shared/household-types';
import { DEFAULT_PREFERENCES } from '../shared/household-privacy';

export type { MemberRole };

const QUIET_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export type MemberRow = {
  id: number;
  householdId: number;
  userId: number;
  userName: string | null;
  memberRole: MemberRole;
  status: 'active' | 'revoked';
  joinedAt: string;
  revokedAt: string | null;
};

export class HouseholdError extends Error {
  constructor(
    public readonly code: 'NOT_FOUND' | 'CONFLICT' | 'FORBIDDEN',
    message: string,
  ) {
    super(message);
    this.name = 'HouseholdError';
  }
}

const INVITE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function generateInviteCode(): string {
  let code = '';
  for (let i = 0; i < 8; i++) code += INVITE_ALPHABET[crypto.randomInt(INVITE_ALPHABET.length)];
  return code;
}

const MEMBER_SELECT = `
  SELECT m.id, m.household_id AS householdId, m.user_id AS userId, u.name AS userName,
         m.member_role AS memberRole, m.status, m.joined_at AS joinedAt, m.revoked_at AS revokedAt
  FROM household_members m LEFT JOIN users u ON u.id = m.user_id`;

// Sharing consent is per household, so it never carries over a membership change.
// UPDATE only: no preferences row is created for users who never set any.
function resetSharingConsent(db: Database.Database, userId: number): void {
  db.prepare(
    `UPDATE member_preferences SET share_records_with_household = 0, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?`,
  ).run(userId);
}

export function makeHouseholdRepo(db: Database.Database) {
  const repo = {
    createCommunity(input: { code: string; name: string }): number {
      const r = db
        .prepare(`INSERT INTO communities (code, name) VALUES (?, ?)`)
        .run(input.code, input.name);
      return Number(r.lastInsertRowid);
    },

    createHousehold(input: {
      communityId: number;
      unitId?: number | null;
      name: string;
      managerUserId: number;
    }): number {
      return db.transaction(() => {
        const r = db
          .prepare(`INSERT INTO households (community_id, unit_id, name) VALUES (?, ?, ?)`)
          .run(input.communityId, input.unitId ?? null, input.name);
        const householdId = Number(r.lastInsertRowid);
        db.prepare(
          `INSERT INTO household_members (household_id, user_id, member_role) VALUES (?, ?, 'manager')`,
        ).run(householdId, input.managerUserId);
        resetSharingConsent(db, input.managerUserId);
        return householdId;
      })();
    },

    activeMembership(userId: number): MemberRow | null {
      const row = db
        .prepare(`${MEMBER_SELECT} WHERE m.user_id = ? AND m.status = 'active'`)
        .get(userId) as MemberRow | undefined;
      return row ?? null;
    },

    createInvite(input: {
      householdId: number;
      memberRole: MemberRole;
      createdBy: number;
      now: number;
      ttlMinutes?: number;
      guardianConfirmed?: boolean;
      guardianConsentVersion?: string;
    }): { code: string; expiresAt: number } {
      const actor = db
        .prepare(
          `SELECT member_role AS memberRole FROM household_members
           WHERE household_id = ? AND user_id = ? AND status = 'active'`,
        )
        .get(input.householdId, input.createdBy) as { memberRole: MemberRole } | undefined;
      if (actor?.memberRole !== 'manager') {
        throw new HouseholdError('FORBIDDEN', '只有家戶管理者可以建立邀請碼');
      }
      if (input.memberRole === 'child' && !(input.guardianConfirmed === true && input.guardianConsentVersion)) {
        throw new HouseholdError('CONFLICT', '邀請兒童需由法定代理人確認同意');
      }
      const ttlMinutes = input.ttlMinutes ?? 1440;
      if (!Number.isInteger(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > 10080) {
        throw new HouseholdError('CONFLICT', '邀請碼有效時間需在 1 分鐘到 7 天之間');
      }
      const guardianVersion = input.memberRole === 'child' ? input.guardianConsentVersion! : null;
      const expiresAt = input.now + ttlMinutes * 60000;
      for (let attempt = 0; attempt < 5; attempt++) {
        const code = generateInviteCode();
        const r = db
          .prepare(
            `INSERT OR IGNORE INTO household_invites (code, household_id, member_role, created_by, expires_at, guardian_consent_version)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(code, input.householdId, input.memberRole, input.createdBy, expiresAt, guardianVersion);
        if (r.changes === 1) return { code, expiresAt };
      }
      throw new HouseholdError('CONFLICT', '無法產生邀請碼，請重試');
    },

    redeemInvite(input: { code: string; userId: number; now: number }): MemberRow {
      return db.transaction(() => {
        const claim = db
          .prepare(
            `UPDATE household_invites SET used_by = ?, used_at = ?
             WHERE code = ? AND used_at IS NULL AND expires_at > ?`,
          )
          .run(input.userId, new Date(input.now).toISOString(), input.code, input.now);
        if (claim.changes !== 1) {
          const inv = db
            .prepare(`SELECT used_at AS usedAt FROM household_invites WHERE code = ?`)
            .get(input.code) as { usedAt: string | null } | undefined;
          if (!inv) throw new HouseholdError('NOT_FOUND', '邀請碼不存在');
          if (inv.usedAt) throw new HouseholdError('CONFLICT', '邀請碼已使用');
          throw new HouseholdError('CONFLICT', '邀請碼已過期');
        }
        // Throwing below rolls back the claim, so a failed join does not burn the code.
        const existing = db
          .prepare(`SELECT 1 FROM household_members WHERE user_id = ? AND status = 'active'`)
          .get(input.userId);
        if (existing) throw new HouseholdError('CONFLICT', '已加入其他家戶，請先退出');
        const inv = db
          .prepare(
            `SELECT household_id AS householdId, member_role AS memberRole, created_by AS createdBy,
                    guardian_consent_version AS guardianVersion
             FROM household_invites WHERE code = ?`,
          )
          .get(input.code) as {
          householdId: number;
          memberRole: MemberRole;
          createdBy: number;
          guardianVersion: string | null;
        };
        const creator = db
          .prepare(
            `SELECT 1 FROM household_members
             WHERE household_id = ? AND user_id = ? AND member_role = 'manager' AND status = 'active'`,
          )
          .get(inv.householdId, inv.createdBy);
        if (!creator) throw new HouseholdError('CONFLICT', '邀請碼已失效');
        const r = db
          .prepare(`INSERT INTO household_members (household_id, user_id, member_role) VALUES (?, ?, ?)`)
          .run(inv.householdId, input.userId, inv.memberRole);
        resetSharingConsent(db, input.userId);
        if (inv.memberRole === 'child') {
          db.prepare(
            `INSERT INTO consent_records (user_id, doc_key, version, action, acted_by, channel, created_at)
             VALUES (?, 'child_guardian', ?, 'accept', ?, 'web', ?)`,
          ).run(input.userId, inv.guardianVersion, inv.createdBy, input.now);
          // A child always uses kid mode. Only this join path sets it, the child cannot turn it off.
          db.prepare(
            `INSERT INTO member_preferences (user_id, kid_mode) VALUES (?, 1)
             ON CONFLICT(user_id) DO UPDATE SET kid_mode = 1, updated_at = CURRENT_TIMESTAMP`,
          ).run(input.userId);
        }
        return db.prepare(`${MEMBER_SELECT} WHERE m.id = ?`).get(Number(r.lastInsertRowid)) as MemberRow;
      })();
    },

    revokeMember(input: {
      householdId: number;
      targetUserId: number;
      actorUserId: number;
      now: number;
    }): MemberRow {
      return db.transaction(() => {
        if (input.actorUserId !== input.targetUserId) {
          const actor = db
            .prepare(
              `SELECT member_role AS memberRole FROM household_members
               WHERE household_id = ? AND user_id = ? AND status = 'active'`,
            )
            .get(input.householdId, input.actorUserId) as { memberRole: MemberRole } | undefined;
          if (actor?.memberRole !== 'manager') {
            throw new HouseholdError('FORBIDDEN', '只有家戶管理者可以移除成員');
          }
        }
        const target = db
          .prepare(`${MEMBER_SELECT} WHERE m.household_id = ? AND m.user_id = ? AND m.status = 'active'`)
          .get(input.householdId, input.targetUserId) as MemberRow | undefined;
        if (!target) throw new HouseholdError('NOT_FOUND', '找不到此家戶成員');
        if (target.memberRole === 'manager') {
          const { n } = db
            .prepare(
              `SELECT COUNT(*) AS n FROM household_members
               WHERE household_id = ? AND member_role = 'manager' AND status = 'active'`,
            )
            .get(input.householdId) as { n: number };
          if (n <= 1) throw new HouseholdError('CONFLICT', '家戶至少需保留一位管理者');
        }
        db.prepare(
          `UPDATE household_members SET status = 'revoked', revoked_at = ?, revoked_by = ? WHERE id = ?`,
        ).run(new Date(input.now).toISOString(), input.actorUserId, target.id);
        db.prepare(
          `UPDATE household_invites SET expires_at = 0 WHERE created_by = ? AND household_id = ? AND used_at IS NULL`,
        ).run(input.targetUserId, input.householdId);
        resetSharingConsent(db, input.targetUserId);
        return db.prepare(`${MEMBER_SELECT} WHERE m.id = ?`).get(target.id) as MemberRow;
      })();
    },

    /** Turns "share my records with the household" off. Leaves every other preference as it is. */
    resetSharingConsent(userId: number): void {
      resetSharingConsent(db, userId);
    },

    members(householdId: number): MemberRow[] {
      return db
        .prepare(`${MEMBER_SELECT} WHERE m.household_id = ? ORDER BY m.id`)
        .all(householdId) as MemberRow[];
    },

    getPreferences(userId: number): MemberPreferences {
      const row = db
        .prepare(
          `SELECT share_records_with_household AS share, receive_household_push AS push,
                  quiet_start AS quietStart, quiet_end AS quietEnd, kid_mode AS kid
           FROM member_preferences WHERE user_id = ?`,
        )
        .get(userId) as
        | { share: number; push: number; quietStart: string | null; quietEnd: string | null; kid: number }
        | undefined;
      if (!row) return { ...DEFAULT_PREFERENCES };
      return {
        shareRecordsWithHousehold: row.share === 1,
        receiveHouseholdPush: row.push === 1,
        quietStart: row.quietStart,
        quietEnd: row.quietEnd,
        kidMode: row.kid === 1,
      };
    },

    updatePreferences(userId: number, patch: Partial<MemberPreferences>): MemberPreferences {
      for (const key of ['quietStart', 'quietEnd'] as const) {
        const v = patch[key];
        if (v !== undefined && v !== null && !QUIET_TIME_RE.test(v)) {
          throw new HouseholdError('CONFLICT', '安靜時段格式需為 HH:MM');
        }
      }
      return db.transaction(() => {
        const next = { ...repo.getPreferences(userId) };
        for (const key of Object.keys(next) as (keyof MemberPreferences)[]) {
          if (patch[key] !== undefined) (next as Record<string, unknown>)[key] = patch[key];
        }
        db.prepare(
          `INSERT INTO member_preferences
             (user_id, share_records_with_household, receive_household_push, quiet_start, quiet_end, kid_mode, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
           ON CONFLICT(user_id) DO UPDATE SET
             share_records_with_household = excluded.share_records_with_household,
             receive_household_push = excluded.receive_household_push,
             quiet_start = excluded.quiet_start,
             quiet_end = excluded.quiet_end,
             kid_mode = excluded.kid_mode,
             updated_at = CURRENT_TIMESTAMP`,
        ).run(
          userId,
          next.shareRecordsWithHousehold ? 1 : 0,
          next.receiveHouseholdPush ? 1 : 0,
          next.quietStart,
          next.quietEnd,
          next.kidMode ? 1 : 0,
        );
        return next;
      })();
    },
  };
  return repo;
}

export type HouseholdRepo = ReturnType<typeof makeHouseholdRepo>;
