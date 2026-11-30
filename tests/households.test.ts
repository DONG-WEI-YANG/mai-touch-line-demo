import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'fs';
import { makeHouseholdRepo, HouseholdError, type HouseholdRepo } from '../src/server/household-repo';

const SQL_021 = fs.readFileSync('migrations/sqlite/0021_households.sql', 'utf8');
const SQL_022 = fs.readFileSync('migrations/sqlite/0022_legal_consents.sql', 'utf8');

let db: Database.Database;
let repo: HouseholdRepo;
let communityId: number;

beforeEach(() => {
  db = new Database(':memory:');
  db.prepare(`CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, role TEXT)`).run();
  db.prepare(
    `INSERT INTO users (id, name, role) VALUES (1,'Alice','resident'),(2,'Bob','resident'),(3,'Kid','resident'),(4,'Carol','resident'),(9,'Admin','admin')`,
  ).run();
  for (const stmt of [SQL_021, SQL_022].join('\n').split(';').map((s) => s.trim()).filter(Boolean)) {
    db.prepare(stmt).run();
  }
  repo = makeHouseholdRepo(db);
  communityId = repo.createCommunity({ code: 'MAI', name: 'Mai Community' });
});

describe('HouseholdRepo', () => {
  it('createHousehold makes the creator an active manager', () => {
    const hid = repo.createHousehold({ communityId, unitId: 101, name: 'A1', managerUserId: 1 });
    expect(repo.activeMembership(1)).toMatchObject({
      householdId: hid,
      userName: 'Alice',
      memberRole: 'manager',
      status: 'active',
    });
    expect(repo.members(hid)).toHaveLength(1);
  });

  it('duplicate unit in same community rejected', () => {
    repo.createHousehold({ communityId, unitId: 101, name: 'A1', managerUserId: 1 });
    expect(() =>
      repo.createHousehold({ communityId, unitId: 101, name: 'A1b', managerUserId: 4 }),
    ).toThrow();
    expect(repo.activeMembership(4)).toBeNull();
  });

  it('user can be active in only one household', () => {
    repo.createHousehold({ communityId, unitId: 101, name: 'A1', managerUserId: 1 });
    expect(() =>
      repo.createHousehold({ communityId, unitId: 102, name: 'A2', managerUserId: 1 }),
    ).toThrow();
    const count = db.prepare(`SELECT COUNT(*) AS n FROM households`).get() as { n: number };
    expect(count.n).toBe(1);
  });
});

describe('HouseholdRepo invites and membership', () => {
  const now = Date.UTC(2026, 10, 25, 2, 0);
  let hh: number;

  beforeEach(() => {
    hh = repo.createHousehold({ communityId, unitId: 101, name: 'A1', managerUserId: 1 });
  });

  const invite = (memberRole: 'manager' | 'member' | 'child' = 'member', createdBy = 1) =>
    repo.createInvite({ householdId: hh, memberRole, createdBy, now });

  const codeOf = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      return e as HouseholdError;
    }
    throw new Error('expected throw');
  };

  it('manager invites, Bob redeems as member', () => {
    const { code, expiresAt } = invite();
    expect(code).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/);
    expect(expiresAt).toBe(now + 1440 * 60000);
    const row = repo.redeemInvite({ code, userId: 2, now });
    expect(row.memberRole).toBe('member');
    expect(repo.members(hh).filter((m) => m.status === 'active')).toHaveLength(2);
  });

  it('invite single-use', () => {
    const { code } = invite();
    repo.redeemInvite({ code, userId: 2, now });
    const err = codeOf(() => repo.redeemInvite({ code, userId: 3, now }));
    expect(err.code).toBe('CONFLICT');
    expect(err.message).toBe('邀請碼已使用');
  });

  it('expired invite', () => {
    const { code } = invite();
    const err = codeOf(() => repo.redeemInvite({ code, userId: 2, now: now + 1441 * 60000 }));
    expect(err.code).toBe('CONFLICT');
    expect(err.message).toBe('邀請碼已過期');
  });

  it('unknown code', () => {
    const err = codeOf(() => repo.redeemInvite({ code: 'ZZZZZZZZ', userId: 2, now }));
    expect(err.code).toBe('NOT_FOUND');
    expect(err.message).toBe('邀請碼不存在');
  });

  it('already in another household', () => {
    repo.createHousehold({ communityId, unitId: 102, name: 'B1', managerUserId: 4 });
    const { code } = invite();
    const err = codeOf(() => repo.redeemInvite({ code, userId: 4, now }));
    expect(err.code).toBe('CONFLICT');
    expect(err.message).toBe('已加入其他家戶，請先退出');
    // the failed attempt must not consume the code
    expect(repo.redeemInvite({ code, userId: 2, now }).userId).toBe(2);
  });

  it('non-manager cannot invite', () => {
    const { code } = invite();
    repo.redeemInvite({ code, userId: 2, now });
    const err = codeOf(() => invite('member', 2));
    expect(err.code).toBe('FORBIDDEN');
  });

  it('manager invite is allowed', () => {
    const { code } = invite('manager');
    expect(repo.redeemInvite({ code, userId: 2, now }).memberRole).toBe('manager');
  });

  it('member leaves self', () => {
    repo.redeemInvite({ code: invite().code, userId: 2, now });
    const row = repo.revokeMember({ householdId: hh, targetUserId: 2, actorUserId: 2, now });
    expect(row.status).toBe('revoked');
    expect(row.revokedAt).not.toBeNull();
    expect(repo.members(hh).some((m) => m.userId === 2)).toBe(true);
    expect(repo.activeMembership(2)).toBeNull();
  });

  it('member cannot revoke others, manager can', () => {
    repo.redeemInvite({ code: invite().code, userId: 2, now });
    repo.redeemInvite({ code: invite().code, userId: 3, now });
    const err = codeOf(() =>
      repo.revokeMember({ householdId: hh, targetUserId: 3, actorUserId: 2, now }),
    );
    expect(err.code).toBe('FORBIDDEN');
    const row = repo.revokeMember({ householdId: hh, targetUserId: 3, actorUserId: 1, now });
    expect(row.status).toBe('revoked');
  });

  it('last manager cannot leave or be revoked', () => {
    const err = codeOf(() =>
      repo.revokeMember({ householdId: hh, targetUserId: 1, actorUserId: 1, now }),
    );
    expect(err.code).toBe('CONFLICT');
    expect(err.message).toBe('家戶至少需保留一位管理者');
    expect(repo.activeMembership(1)).not.toBeNull();
  });

  it('revoked user can rejoin via new invite', () => {
    repo.redeemInvite({ code: invite().code, userId: 2, now });
    repo.revokeMember({ householdId: hh, targetUserId: 2, actorUserId: 2, now });
    repo.redeemInvite({ code: invite().code, userId: 2, now });
    expect(repo.activeMembership(2)?.status).toBe('active');
    expect(repo.members(hh).filter((m) => m.userId === 2)).toHaveLength(2);
  });

  it('child invite requires guardian confirmation', () => {
    const err = codeOf(() => repo.createInvite({ householdId: hh, memberRole: 'child', createdBy: 1, now }));
    expect(err.code).toBe('CONFLICT');
    expect(err.message).toBe('邀請兒童需由法定代理人確認同意');
    const err2 = codeOf(() =>
      repo.createInvite({ householdId: hh, memberRole: 'child', createdBy: 1, now, guardianConfirmed: true }),
    );
    expect(err2.code).toBe('CONFLICT');
  });

  it('redeeming a child invite records guardian consent', () => {
    const { code } = repo.createInvite({
      householdId: hh,
      memberRole: 'child',
      createdBy: 1,
      now,
      guardianConfirmed: true,
      guardianConsentVersion: 'draft-2026-11-30',
    });
    repo.redeemInvite({ code, userId: 3, now });
    const rows = db.prepare(`SELECT * FROM consent_records WHERE user_id = 3`).all() as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      doc_key: 'child_guardian',
      version: 'draft-2026-11-30',
      action: 'accept',
      acted_by: 1,
      channel: 'web',
    });
  });

  it('concurrent redeem yields one member', () => {
    const { code } = invite();
    const results = [2, 3].map((userId) => {
      try {
        return repo.redeemInvite({ code, userId, now });
      } catch (e) {
        return e;
      }
    });
    expect(results.filter((r) => !(r instanceof Error))).toHaveLength(1);
    expect(repo.members(hh)).toHaveLength(2);
  });

  describe('stale privilege hardening', () => {
    const bobManagerWithInvite = () => {
      const a = invite('manager');
      repo.redeemInvite({ code: a.code, userId: 2, now });
      return invite('member', 2).code;
    };

    it('invite from a revoked manager is rejected', () => {
      const code = bobManagerWithInvite();
      repo.revokeMember({ householdId: hh, targetUserId: 2, actorUserId: 1, now });
      const err = codeOf(() => repo.redeemInvite({ code, userId: 3, now }));
      expect(err.code).toBe('CONFLICT');
      expect(err.message).toBe('邀請碼已過期');
      expect(repo.members(hh).some((m) => m.userId === 3)).toBe(false);
    });

    it('invite from a manager no longer active is rejected even if not expired', () => {
      const code = bobManagerWithInvite();
      db.prepare(`UPDATE household_members SET status='revoked' WHERE user_id=2`).run();
      const err = codeOf(() => repo.redeemInvite({ code, userId: 3, now }));
      expect(err.code).toBe('CONFLICT');
      expect(err.message).toBe('邀請碼已失效');
      expect(repo.members(hh).some((m) => m.userId === 3)).toBe(false);
      const row = db.prepare(`SELECT used_at AS usedAt FROM household_invites WHERE code = ?`).get(code) as {
        usedAt: string | null;
      };
      expect(row.usedAt).toBeNull();
    });

    it("revoking a member leaves other managers' invites valid", () => {
      const { code } = invite('member');
      const b = invite('member');
      repo.redeemInvite({ code: b.code, userId: 2, now });
      repo.revokeMember({ householdId: hh, targetUserId: 2, actorUserId: 1, now });
      expect(repo.redeemInvite({ code, userId: 3, now }).userId).toBe(3);
    });

    it('ttl bounds', () => {
      for (const ttlMinutes of [0, 10081, 1.5]) {
        const err = codeOf(() => repo.createInvite({ householdId: hh, memberRole: 'member', createdBy: 1, now, ttlMinutes }));
        expect(err.code).toBe('CONFLICT');
        expect(err.message).toBe('邀請碼有效時間需在 1 分鐘到 7 天之間');
      }
      for (const ttlMinutes of [1, 10080]) {
        expect(repo.createInvite({ householdId: hh, memberRole: 'member', createdBy: 1, now, ttlMinutes }).expiresAt).toBe(
          now + ttlMinutes * 60000,
        );
      }
    });
  });
});
