import type Database from 'better-sqlite3';
import type { MemberRole } from '../shared/household-types';

export type { MemberRole };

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

const MEMBER_SELECT = `
  SELECT m.id, m.household_id AS householdId, m.user_id AS userId, u.name AS userName,
         m.member_role AS memberRole, m.status, m.joined_at AS joinedAt, m.revoked_at AS revokedAt
  FROM household_members m LEFT JOIN users u ON u.id = m.user_id`;

export function makeHouseholdRepo(db: Database.Database) {
  return {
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
        return householdId;
      })();
    },

    activeMembership(userId: number): MemberRow | null {
      const row = db
        .prepare(`${MEMBER_SELECT} WHERE m.user_id = ? AND m.status = 'active'`)
        .get(userId) as MemberRow | undefined;
      return row ?? null;
    },

    members(householdId: number): MemberRow[] {
      return db
        .prepare(`${MEMBER_SELECT} WHERE m.household_id = ? ORDER BY m.id`)
        .all(householdId) as MemberRow[];
    },
  };
}

export type HouseholdRepo = ReturnType<typeof makeHouseholdRepo>;
