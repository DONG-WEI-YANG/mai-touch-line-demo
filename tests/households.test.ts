import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'fs';
import { makeHouseholdRepo, HouseholdError, type HouseholdRepo } from '../src/server/household-repo';
import { makeConsentRepo, type ConsentRepo } from '../src/server/consent-repo';
import {
  householdsRouter,
  setHouseholdRepoForTests,
  resetHouseholdRepoForTests,
  setConsentRepoForTests,
  resetConsentRepoForTests,
} from '../src/server/routers/households';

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

  it('redeeming a child invite turns kid mode on, a member invite does not', () => {
    repo.updatePreferences(3, { quietStart: '21:00', quietEnd: '07:00' });
    const { code } = repo.createInvite({
      householdId: hh, memberRole: 'child', createdBy: 1, now, guardianConfirmed: true, guardianConsentVersion: 'v1',
    });
    repo.redeemInvite({ code, userId: 3, now });
    expect(repo.getPreferences(3)).toMatchObject({ kidMode: true, quietStart: '21:00', quietEnd: '07:00' });
    repo.redeemInvite({ code: invite().code, userId: 2, now });
    expect(repo.getPreferences(2).kidMode).toBe(false);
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

describe('householdsRouter', () => {
  let consent: ConsentRepo;
  let hh: number;
  const t0 = Date.now();
  const publish = (docKey: 'privacy_notice' | 'service_terms' | 'child_guardian', version: string, effectiveAt = t0 - 60000) =>
    consent.publish({ docKey, version, title: `${docKey} ${version}`, body: 'body', effectiveAt });
  const CUR = { privacy_notice: 'v1', service_terms: 'v1' };
  const savedProfile = process.env.APP_PROFILE;
  const acceptCurrent = (userId: number) => {
    for (const docKey of ['privacy_notice', 'service_terms'] as const) {
      consent.record({ userId, docKey, version: consent.current(docKey, Date.now())!.version, action: 'accept', actedBy: userId, channel: 'web', now: t0 });
    }
  };

  beforeEach(() => {
    consent = makeConsentRepo(db);
    for (const k of ['privacy_notice', 'service_terms', 'child_guardian'] as const) publish(k, 'v1');
    hh = repo.createHousehold({ communityId, unitId: 101, name: 'A1', managerUserId: 1 });
    repo.createHousehold({ communityId, unitId: 102, name: 'B1', managerUserId: 4 });
    // Both managers have accepted the current documents, as they would have on joining.
    for (const userId of [1, 4]) acceptCurrent(userId);
    setHouseholdRepoForTests(repo);
    setConsentRepoForTests(consent, db);
  });

  afterEach(() => {
    if (savedProfile === undefined) delete process.env.APP_PROFILE;
    else process.env.APP_PROFILE = savedProfile;
    resetHouseholdRepoForTests();
    resetConsentRepoForTests();
  });

  function callerFor(role: 'resident' | 'admin' | 'logistics', userId: number) {
    return householdsRouter.createCaller({
      user: { id: userId, role, openId: `u${userId}` },
      req: { protocol: 'https', headers: {} },
      res: { clearCookie: () => {} },
    } as any);
  }
  const rowsFor = (uid: number) =>
    (db.prepare(`SELECT COUNT(*) AS n FROM consent_records WHERE user_id = ?`).get(uid) as { n: number }).n;

  it('manager invites, Bob joins, mine lists 2', async () => {
    const { code } = await callerFor('resident', 1).createInvite({ memberRole: 'member' });
    await callerFor('resident', 2).redeemInvite({ code, accepted: CUR });
    const mine = await callerFor('resident', 1).mine();
    expect(mine.household).toMatchObject({ id: hh, name: 'A1', communityId });
    expect(mine.myRole).toBe('manager');
    expect(mine.members).toHaveLength(2);
  });

  it('mine without household', async () => {
    expect(await callerFor('resident', 3).mine()).toEqual({
      household: null, myRole: null, members: [], consentRequired: false,
    });
  });

  it('child cannot create invites', async () => {
    const { code } = await callerFor('resident', 1).createInvite({ memberRole: 'child', guardianConfirmed: true });
    await callerFor('resident', 3).redeemInvite({ code, accepted: { privacy_notice: '', service_terms: '' } });
    await expect(callerFor('resident', 3).createInvite({ memberRole: 'member' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('child invite without guardianConfirmed is CONFLICT', async () => {
    await expect(callerFor('resident', 1).createInvite({ memberRole: 'child' })).rejects.toMatchObject({
      code: 'CONFLICT',
      message: '邀請兒童需由法定代理人確認同意',
    });
  });

  it('revoking a user outside own household is FORBIDDEN', async () => {
    const { code } = await callerFor('resident', 1).createInvite({ memberRole: 'member' });
    await callerFor('resident', 2).redeemInvite({ code, accepted: CUR });
    await expect(callerFor('resident', 4).revokeMember({ targetUserId: 2 })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(repo.activeMembership(2)).not.toBeNull();
  });

  it('manager revokes own member', async () => {
    const { code } = await callerFor('resident', 1).createInvite({ memberRole: 'member' });
    await callerFor('resident', 2).redeemInvite({ code, accepted: CUR });
    const r = await callerFor('resident', 1).revokeMember({ targetUserId: 2 });
    expect(r.status).toBe('revoked');
  });

  it('resident cannot list, staff can, admin createHousehold', async () => {
    await expect(callerFor('resident', 1).list({ communityId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const rows = await callerFor('logistics', 9).list({ communityId });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ name: 'A1', activeMembers: 1 });
    const r = await callerFor('admin', 9).createHousehold({ communityId, unitId: 103, name: 'C1', managerUserId: 2 });
    expect(r.id).toBeGreaterThan(0);
    await expect(callerFor('admin', 9).createHousehold({ communityId, unitId: 103, name: 'dup', managerUserId: 3 })).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('redeem code is case-insensitive', async () => {
    const { code } = await callerFor('resident', 1).createInvite({ memberRole: 'member' });
    const m = await callerFor('resident', 2).redeemInvite({ code: code.toLowerCase(), accepted: CUR });
    expect(m.userId).toBe(2);
  });

  it('stale version blocks the join', async () => {
    const { code } = await callerFor('resident', 1).createInvite({ memberRole: 'member' });
    await expect(
      callerFor('resident', 2).redeemInvite({ code, accepted: { privacy_notice: 'old', service_terms: 'v1' } }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED', message: '請先閱讀並同意最新版個資告知與服務說明' });
    expect(repo.members(hh)).toHaveLength(1);
    expect(rowsFor(2)).toBe(0);
    const m = await callerFor('resident', 2).redeemInvite({ code, accepted: CUR });
    expect(m.userId).toBe(2);
  });

  it('rolls back the join when recording consent fails', async () => {
    const { code } = await callerFor('resident', 1).createInvite({ memberRole: 'member' });
    const broken = { ...consent, record: () => { throw new Error('disk full'); } } as ConsentRepo;
    setConsentRepoForTests(broken, db);
    await expect(callerFor('resident', 2).redeemInvite({ code, accepted: CUR })).rejects.toThrow();
    expect(repo.activeMembership(2)).toBeNull();
    setConsentRepoForTests(consent, db);
    expect((await callerFor('resident', 2).redeemInvite({ code, accepted: CUR })).userId).toBe(2);
  });

  it('join writes both consents', async () => {
    const { code } = await callerFor('resident', 1).createInvite({ memberRole: 'member' });
    await callerFor('resident', 2).redeemInvite({ code, accepted: CUR });
    const st = await callerFor('resident', 2).consentStatus();
    for (const k of ['privacy_notice', 'service_terms']) {
      expect(st.find((s) => s.docKey === k)?.upToDate).toBe(true);
    }
  });

  it('new version sets consentRequired until accepted', async () => {
    const { code } = await callerFor('resident', 1).createInvite({ memberRole: 'member' });
    await callerFor('resident', 2).redeemInvite({ code, accepted: CUR });
    expect((await callerFor('resident', 2).mine()).consentRequired).toBe(false);
    publish('service_terms', 'v2', t0 - 1000);
    expect((await callerFor('resident', 2).mine()).consentRequired).toBe(true);
    await expect(
      callerFor('resident', 2).acceptConsent({ accepted: [{ docKey: 'service_terms', version: 'v1' }] }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await callerFor('resident', 2).acceptConsent({ accepted: [{ docKey: 'service_terms', version: 'v2' }] });
    expect((await callerFor('resident', 2).mine()).consentRequired).toBe(false);
  });

  it('withdrawConsent appends a web withdraw row and flips status', async () => {
    const { code } = await callerFor('resident', 1).createInvite({ memberRole: 'member' });
    await callerFor('resident', 2).redeemInvite({ code, accepted: CUR });
    const st = await callerFor('resident', 2).withdrawConsent({ docKeys: ['privacy_notice'] });
    expect(st.find((s) => s.docKey === 'privacy_notice')).toMatchObject({ withdrawn: true, upToDate: false });
    const row = db.prepare(`SELECT action, channel FROM consent_records WHERE user_id = 2 ORDER BY id DESC LIMIT 1`).get();
    expect(row).toEqual({ action: 'withdraw', channel: 'web' });
    await expect(callerFor('resident', 2).withdrawConsent({ docKeys: ['child_guardian'] } as any)).rejects.toThrow();
    await expect(callerFor('resident', 2).withdrawConsent({ docKeys: [] })).rejects.toThrow();
    await expect(callerFor('resident', 2).withdrawConsent({ docKeys: ['privacy_notice', 'privacy_notice'] })).rejects.toThrow();
  });

  it('withdraw is atomic across documents', async () => {
    const { code } = await callerFor('resident', 1).createInvite({ memberRole: 'member' });
    await callerFor('resident', 2).redeemInvite({ code, accepted: CUR });
    let calls = 0;
    const flaky = {
      ...consent,
      record: (input: Parameters<ConsentRepo['record']>[0]) => {
        if (++calls === 2) throw new Error('disk full');
        return consent.record(input);
      },
    } as ConsentRepo;
    setConsentRepoForTests(flaky, db);
    await expect(
      callerFor('resident', 2).withdrawConsent({ docKeys: ['privacy_notice', 'service_terms'] }),
    ).rejects.toThrow();
    const n = (db.prepare(`SELECT COUNT(*) AS n FROM consent_records WHERE user_id = 2 AND action = 'withdraw'`).get() as { n: number }).n;
    expect(n).toBe(0);
    setConsentRepoForTests(consent, db);
    const st = await callerFor('resident', 2).withdrawConsent({ docKeys: ['privacy_notice', 'service_terms'] });
    expect(st.filter((x) => x.withdrawn).map((x) => x.docKey).sort()).toEqual(['privacy_notice', 'service_terms']);
  });

  it('legalDocuments returns the three current documents', async () => {
    const docs = await callerFor('resident', 2).legalDocuments();
    expect(docs.map((d) => d.docKey).sort()).toEqual(['child_guardian', 'privacy_notice', 'service_terms']);
    expect(docs[0]).toHaveProperty('body');
  });

  it('missing current document blocks joining in any profile', async () => {
    // Invite first: once a document is missing, the manager's own consent is no longer current.
    const { code } = await callerFor('resident', 1).createInvite({ memberRole: 'member' });
    db.prepare(`DELETE FROM legal_documents WHERE doc_key = 'service_terms'`).run();
    await expect(callerFor('resident', 2).redeemInvite({ code, accepted: CUR })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED', message: '條款尚未正式發布',
    });
    expect(repo.members(hh)).toHaveLength(1);
  });

  it('draft blocks production', async () => {
    const { code } = await callerFor('resident', 1).createInvite({ memberRole: 'member' });
    db.prepare(`DELETE FROM legal_documents`).run();
    for (const k of ['privacy_notice', 'service_terms', 'child_guardian'] as const) publish(k, 'draft-2026-11-30');
    const draft = { privacy_notice: 'draft-2026-11-30', service_terms: 'draft-2026-11-30' };
    process.env.APP_PROFILE = 'production';
    await expect(callerFor('resident', 2).redeemInvite({ code, accepted: draft })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED', message: '條款尚未正式發布',
    });
    await expect(
      callerFor('resident', 2).acceptConsent({ accepted: [{ docKey: 'privacy_notice', version: 'draft-2026-11-30' }] }),
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED', message: '條款尚未正式發布' });
    expect(repo.members(hh)).toHaveLength(1);
    delete process.env.APP_PROFILE;
    expect((await callerFor('resident', 2).redeemInvite({ code, accepted: draft })).userId).toBe(2);
  });

  it('child joins without accepting', async () => {
    const { code } = await callerFor('resident', 1).createInvite({ memberRole: 'child', guardianConfirmed: true });
    const m = await callerFor('resident', 3).redeemInvite({ code, accepted: { privacy_notice: '', service_terms: '' } });
    expect(m.memberRole).toBe('child');
    expect((await callerFor('resident', 3).mine()).consentRequired).toBe(false);
  });

  it('preferences are self only and validated', async () => {
    const c = callerFor('resident', 1);
    expect((await c.preferences()).shareRecordsWithHousehold).toBe(false);
    const p = await c.updatePreferences({ quietStart: '22:00', quietEnd: '07:00' });
    expect(p).toMatchObject({ quietStart: '22:00', quietEnd: '07:00' });
    await expect(c.updatePreferences({ quietStart: '25:00' })).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(c.updatePreferences({ receiveHouseholdPush: 'yes' } as any)).rejects.toThrow();
    expect((await callerFor('resident', 2).preferences()).quietStart).toBeNull();
  });

  describe('consent gate after joining (F1)', () => {
    const STALE = { code: 'PRECONDITION_FAILED', message: '請先閱讀並同意最新版個資告知與服務說明' };
    const joinBob = async () => {
      const { code } = await callerFor('resident', 1).createInvite({ memberRole: 'member' });
      await callerFor('resident', 2).redeemInvite({ code, accepted: CUR });
    };
    const expectGated = async () => {
      const alice = callerFor('resident', 1);
      await expect(alice.createInvite({ memberRole: 'manager' })).rejects.toMatchObject(STALE);
      await expect(alice.updatePreferences({ shareRecordsWithHousehold: true })).rejects.toMatchObject(STALE);
      await expect(alice.revokeMember({ targetUserId: 2 })).rejects.toMatchObject(STALE);
      expect(repo.activeMembership(2)).not.toBeNull();
      expect(repo.getPreferences(1).shareRecordsWithHousehold).toBe(false);
    };
    const expectOpen = async () => {
      const alice = callerFor('resident', 1);
      expect((await alice.createInvite({ memberRole: 'manager' })).code).toHaveLength(8);
      expect((await alice.updatePreferences({ shareRecordsWithHousehold: true })).shareRecordsWithHousehold).toBe(true);
      expect((await alice.revokeMember({ targetUserId: 2 })).status).toBe('revoked');
    };

    it('withdrawing blocks invite, sharing and revoking until accepted again', async () => {
      await joinBob();
      await callerFor('resident', 1).withdrawConsent({ docKeys: ['privacy_notice', 'service_terms'] });
      await expectGated();
      // Reads and the consent procedures themselves stay open.
      const alice = callerFor('resident', 1);
      expect((await alice.mine()).consentRequired).toBe(true);
      expect(await alice.preferences()).toMatchObject({ shareRecordsWithHousehold: false });
      expect(await alice.legalDocuments()).toHaveLength(3);
      await alice.acceptConsent({
        accepted: [{ docKey: 'privacy_notice', version: 'v1' }, { docKey: 'service_terms', version: 'v1' }],
      });
      const st = await alice.consentStatus();
      for (const k of ['privacy_notice', 'service_terms']) {
        expect(st.find((s) => s.docKey === k)).toMatchObject({ withdrawn: false, upToDate: true });
      }
      await expectOpen();
    });

    it('withdrawing one document is enough to block', async () => {
      await joinBob();
      await callerFor('resident', 1).withdrawConsent({ docKeys: ['service_terms'] });
      await expectGated();
    });

    it('self-leave still works after withdrawing', async () => {
      await joinBob();
      await callerFor('resident', 2).withdrawConsent({ docKeys: ['privacy_notice', 'service_terms'] });
      expect((await callerFor('resident', 2).revokeMember({ targetUserId: 2 })).status).toBe('revoked');
      expect(repo.activeMembership(2)).toBeNull();
    });

    it('a newer document version blocks the same calls', async () => {
      await joinBob();
      publish('privacy_notice', 'v2', t0 - 1000);
      await expectGated();
      await callerFor('resident', 1).acceptConsent({ accepted: [{ docKey: 'privacy_notice', version: 'v2' }] });
      await expectOpen();
    });

    it('a caller with no household is not blocked by the gate', async () => {
      expect(rowsFor(3)).toBe(0);
      expect((await callerFor('resident', 3).updatePreferences({ quietStart: '22:00' })).quietStart).toBe('22:00');
      await expect(callerFor('resident', 3).createInvite({ memberRole: 'member' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
  });

  describe('privacy-reducing changes stay open without current consent', () => {
    const STALE = { code: 'PRECONDITION_FAILED', message: '請先閱讀並同意最新版個資告知與服務說明' };
    const bob = () => callerFor('resident', 2);
    const joinBobSharing = async () => {
      const { code } = await callerFor('resident', 1).createInvite({ memberRole: 'member' });
      await bob().redeemInvite({ code, accepted: CUR });
      await bob().updatePreferences({ shareRecordsWithHousehold: true, receiveHouseholdPush: true, quietStart: '21:00', quietEnd: '06:00' });
    };
    const SHARING_ON = { shareRecordsWithHousehold: true, receiveHouseholdPush: true, quietStart: '21:00', quietEnd: '06:00', kidMode: false };

    const expectOnlyReductionsOpen = async () => {
      const before = repo.getPreferences(2);
      for (const patch of [
        { shareRecordsWithHousehold: true },
        { receiveHouseholdPush: true },
        { quietStart: '22:00', quietEnd: '07:00' },
        { receiveHouseholdPush: false, quietStart: '22:00' },
      ]) {
        await expect(bob().updatePreferences(patch)).rejects.toMatchObject(STALE);
        expect(repo.getPreferences(2)).toEqual(before);
      }
      expect((await bob().updatePreferences({ receiveHouseholdPush: false })).receiveHouseholdPush).toBe(false);
      expect((await bob().updatePreferences({ shareRecordsWithHousehold: false })).shareRecordsWithHousehold).toBe(false);
      expect(repo.getPreferences(2)).toMatchObject({ shareRecordsWithHousehold: false, receiveHouseholdPush: false, quietStart: before.quietStart, quietEnd: before.quietEnd });
    };

    it('after withdrawing, only turning sharing or push off is allowed', async () => {
      await joinBobSharing();
      await bob().withdrawConsent({ docKeys: ['service_terms'] });
      expect(repo.getPreferences(2).shareRecordsWithHousehold).toBe(true);
      await expectOnlyReductionsOpen();
    });

    it('an outdated version behaves the same as a withdrawal', async () => {
      await joinBobSharing();
      publish('service_terms', 'v2', t0 - 1000);
      await expectOnlyReductionsOpen();
    });

    it('callers with current consent are unaffected', async () => {
      await joinBobSharing();
      expect(await bob().updatePreferences({ quietStart: '23:00' })).toMatchObject({ quietStart: '23:00', shareRecordsWithHousehold: true });
    });

    it('withdrawing privacy_notice turns sharing off and keeps other preferences', async () => {
      await joinBobSharing();
      await bob().withdrawConsent({ docKeys: ['privacy_notice'] });
      expect(repo.getPreferences(2)).toEqual({ ...SHARING_ON, shareRecordsWithHousehold: false });
    });

    it('withdrawing only service_terms leaves sharing as it was', async () => {
      await joinBobSharing();
      await bob().withdrawConsent({ docKeys: ['service_terms'] });
      expect(repo.getPreferences(2)).toEqual(SHARING_ON);
    });

    it('a failed withdraw leaves sharing unchanged', async () => {
      await joinBobSharing();
      const broken = { ...consent, record: () => { throw new Error('disk full'); } } as ConsentRepo;
      setConsentRepoForTests(broken, db);
      await expect(bob().withdrawConsent({ docKeys: ['privacy_notice', 'service_terms'] })).rejects.toThrow();
      expect(repo.getPreferences(2)).toEqual(SHARING_ON);
    });
  });

  describe('child consent is managed by the guardian (F3)', () => {
    const joinKid = async () => {
      const { code } = await callerFor('resident', 1).createInvite({ memberRole: 'child', guardianConfirmed: true });
      await callerFor('resident', 3).redeemInvite({ code, accepted: { privacy_notice: '', service_terms: '' } });
    };
    const CHILD_FORBIDDEN = { code: 'FORBIDDEN', message: '兒童帳號的同意由法定代理人管理' };

    it('a child cannot withdraw consent', async () => {
      await joinKid();
      await expect(
        callerFor('resident', 3).withdrawConsent({ docKeys: ['privacy_notice', 'service_terms'] }),
      ).rejects.toMatchObject(CHILD_FORBIDDEN);
      const n = (db.prepare(`SELECT COUNT(*) AS n FROM consent_records WHERE user_id = 3 AND action = 'withdraw'`).get() as { n: number }).n;
      expect(n).toBe(0);
    });

    it('a child cannot accept consent', async () => {
      await joinKid();
      await expect(
        callerFor('resident', 3).acceptConsent({ accepted: [{ docKey: 'privacy_notice', version: 'v1' }] }),
      ).rejects.toMatchObject(CHILD_FORBIDDEN);
      expect(rowsFor(3)).toBe(1);
    });

    it('the child keeps using preferences without accepting', async () => {
      await joinKid();
      expect((await callerFor('resident', 3).updatePreferences({ receiveHouseholdPush: false })).receiveHouseholdPush).toBe(false);
    });
  });

  describe('kidMode is set on join only (F6)', () => {
    it('a child redeem turns kidMode on and the child cannot turn it off', async () => {
      const { code } = await callerFor('resident', 1).createInvite({ memberRole: 'child', guardianConfirmed: true });
      await callerFor('resident', 3).redeemInvite({ code, accepted: { privacy_notice: '', service_terms: '' } });
      expect(repo.getPreferences(3).kidMode).toBe(true);
      await callerFor('resident', 3).updatePreferences({ kidMode: false } as any).catch(() => undefined);
      expect(repo.getPreferences(3).kidMode).toBe(true);
      expect((await callerFor('resident', 3).preferences()).kidMode).toBe(true);
    });

    it('a non-child redeem leaves kidMode off', async () => {
      const { code } = await callerFor('resident', 1).createInvite({ memberRole: 'member' });
      await callerFor('resident', 2).redeemInvite({ code, accepted: CUR });
      expect(repo.getPreferences(2).kidMode).toBe(false);
    });
  });

  describe('admin legal documents and communities (F4)', () => {
    const doc = (over: Record<string, unknown> = {}) => ({
      docKey: 'privacy_notice' as const,
      version: 'r2026.12',
      title: '個人資料告知事項',
      body: '正式內文',
      ...over,
    });

    it('residents and logistics cannot publish documents or create communities', async () => {
      for (const c of [callerFor('resident', 1), callerFor('logistics', 9)]) {
        await expect(c.publishLegalDocument(doc())).rejects.toMatchObject({ code: 'FORBIDDEN' });
        await expect(c.createCommunity({ code: 'NEW-1', name: '新社區' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
      }
      expect(consent.current('privacy_notice', Date.now())?.version).toBe('v1');
      expect((db.prepare(`SELECT COUNT(*) AS n FROM communities`).get() as { n: number }).n).toBe(1);
    });

    it('publishLegalDocument validates input, rejects duplicates and past dates', async () => {
      const admin = callerFor('admin', 9);
      const r = await admin.publishLegalDocument(doc());
      expect(r.docKey).toBe('privacy_notice');
      expect(r.version).toBe('r2026.12');
      expect(Math.abs(r.effectiveAt - Date.now())).toBeLessThan(5000);
      expect(consent.current('privacy_notice', Date.now() + 1)?.version).toBe('r2026.12');
      await expect(admin.publishLegalDocument(doc())).rejects.toMatchObject({ code: 'CONFLICT', message: '此版本已存在' });
      await expect(admin.publishLegalDocument(doc({ version: 'r2', effectiveAt: Date.now() - 120000 }))).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      for (const bad of [{ version: '' }, { version: 'v 1' }, { version: 'x'.repeat(65) }, { title: '' }, { title: 'x'.repeat(201) }, { body: '' }, { body: 'x'.repeat(20001) }, { docKey: 'other' }]) {
        await expect(admin.publishLegalDocument(doc(bad) as any)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      }
      const future = Date.now() + 86400000;
      expect((await admin.publishLegalDocument(doc({ version: 'r3', effectiveAt: future }))).effectiveAt).toBe(future);
    });

    it('an admin-published version is the one a later join requires', async () => {
      const { code } = await callerFor('resident', 1).createInvite({ memberRole: 'member' });
      db.prepare(`DELETE FROM legal_documents`).run();
      const admin = callerFor('admin', 9);
      for (const docKey of ['privacy_notice', 'service_terms'] as const) {
        await admin.publishLegalDocument(doc({ docKey, version: 'v1' }));
      }
      await expect(
        callerFor('resident', 2).redeemInvite({ code, accepted: { privacy_notice: 'draft-2026-11-30', service_terms: 'v1' } }),
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED', message: '請先閱讀並同意最新版個資告知與服務說明' });
      expect((await callerFor('resident', 2).redeemInvite({ code, accepted: CUR })).userId).toBe(2);
    });

    it('createCommunity and listCommunities', async () => {
      const admin = callerFor('admin', 9);
      const { id } = await admin.createCommunity({ code: 'JR-2', name: '第二社區' });
      expect(id).toBeGreaterThan(communityId);
      await expect(admin.createCommunity({ code: 'JR-2', name: '重複' })).rejects.toMatchObject({ code: 'CONFLICT', message: '社區代碼已存在' });
      for (const bad of [{ code: 'J', name: 'x' }, { code: 'jr-3', name: 'x' }, { code: 'X'.repeat(33), name: 'x' }, { code: 'JR-3', name: '' }, { code: 'JR-3', name: 'x'.repeat(101) }]) {
        await expect(admin.createCommunity(bad)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      }
      const rows = await callerFor('logistics', 9).listCommunities();
      expect(rows).toEqual([
        { id: communityId, code: 'MAI', name: 'Mai Community' },
        { id, code: 'JR-2', name: '第二社區' },
      ]);
      await expect(callerFor('resident', 1).listCommunities()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });

    it('production with released documents: joining works end to end', async () => {
      db.prepare(`DELETE FROM legal_documents`).run();
      process.env.APP_PROFILE = 'production';
      const admin = callerFor('admin', 9);
      const released = { privacy_notice: '2026.12-r1', service_terms: '2026.12-r1' };
      for (const docKey of ['privacy_notice', 'service_terms', 'child_guardian'] as const) {
        await admin.publishLegalDocument(doc({ docKey, version: '2026.12-r1' }));
      }
      const { id: newCommunity } = await admin.createCommunity({ code: 'PROD-1', name: '正式社區' });
      await admin.createHousehold({ communityId: newCommunity, unitId: 1, name: 'P1', managerUserId: 2 });
      const bob = callerFor('resident', 2);
      expect((await bob.mine()).consentRequired).toBe(true);
      await expect(bob.createInvite({ memberRole: 'member' })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      await bob.acceptConsent({
        accepted: [{ docKey: 'privacy_notice', version: '2026.12-r1' }, { docKey: 'service_terms', version: '2026.12-r1' }],
      });
      const { code } = await bob.createInvite({ memberRole: 'member' });
      expect((await callerFor('resident', 3).redeemInvite({ code, accepted: released })).memberRole).toBe('member');
      const mine = await callerFor('resident', 3).mine();
      expect(mine.consentRequired).toBe(false);
      expect(mine.members).toHaveLength(2);
    });
  });

  describe('createHousehold manager checks (S2)', () => {
    it('rejects a non-resident manager and an unknown user', async () => {
      const admin = callerFor('admin', 9);
      await expect(admin.createHousehold({ communityId, unitId: 201, name: 'X', managerUserId: 9 })).rejects.toMatchObject({
        code: 'BAD_REQUEST', message: '家戶管理者必須是住戶帳號',
      });
      await expect(admin.createHousehold({ communityId, unitId: 201, name: 'X', managerUserId: 999 })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect((db.prepare(`SELECT COUNT(*) AS n FROM households`).get() as { n: number }).n).toBe(2);
    });
  });

  describe('consent mutations map storage errors (S1)', () => {
    it('a constraint failure is a mapped CONFLICT, not a 500', async () => {
      const constraint = () => { throw Object.assign(new Error('CHECK constraint failed'), { code: 'SQLITE_CONSTRAINT_CHECK' }); };
      setConsentRepoForTests({ ...consent, record: constraint } as ConsentRepo, db);
      const alice = callerFor('resident', 1);
      await expect(alice.acceptConsent({ accepted: [{ docKey: 'privacy_notice', version: 'v1' }] })).rejects.toMatchObject({ code: 'CONFLICT' });
      await expect(alice.withdrawConsent({ docKeys: ['privacy_notice'] })).rejects.toMatchObject({ code: 'CONFLICT' });
    });
  });
});
