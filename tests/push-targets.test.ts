import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'fs';
import { makeHouseholdRepo, type HouseholdRepo } from '../src/server/household-repo';
import { makeConsentRepo, type ConsentRepo } from '../src/server/consent-repo';
import { resolvePushTargets } from '../src/server/services/pushTargets';

const migrationFiles = fs
  .readdirSync('migrations/sqlite')
  .filter((f) => /^(0006|0021|0022)_/.test(f))
  .sort();

const CH = 'ch1';
const now = Date.UTC(2026, 10, 25, 2, 0);
const quietNow = Date.UTC(2026, 10, 25, 15, 30); // 23:30 Taipei

let db: Database.Database;
let repo: HouseholdRepo;
let consent: ConsentRepo;
let hh: number;

beforeEach(() => {
  db = new Database(':memory:');
  db.prepare(`CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, role TEXT)`).run();
  db.prepare(
    `INSERT INTO users (id, name, role) VALUES (1,'Alice','resident'),(2,'Bob','resident'),(3,'Kid','resident'),(4,'Carol','resident')`,
  ).run();
  for (const f of migrationFiles) {
    const sql = fs.readFileSync(`migrations/sqlite/${f}`, 'utf8');
    for (const stmt of sql.split(';').map((s) => s.trim()).filter(Boolean)) db.prepare(stmt).run();
  }
  repo = makeHouseholdRepo(db);
  consent = makeConsentRepo(db);
  const communityId = repo.createCommunity({ code: 'MAI', name: 'Mai' });
  hh = repo.createHousehold({ communityId, unitId: 101, name: 'A1', managerUserId: 1 });
  for (const userId of [2, 3]) {
    const { code } = repo.createInvite({ householdId: hh, memberRole: 'member', createdBy: 1, now });
    repo.redeemInvite({ code, userId, now });
  }
  const bind = db.prepare(`INSERT INTO line_user (channel_id, line_user_id, app_user_id) VALUES (?, ?, ?)`);
  bind.run(CH, 'U1', 1);
  bind.run(CH, 'U2', 2);
  bind.run(CH, 'U3', 3);
});

const household = (extra: { urgent?: boolean; nowMs?: number; userId?: number } = {}) =>
  resolvePushTargets(db, {
    scope: 'household',
    userId: extra.userId ?? 1,
    channelId: CH,
    nowMs: extra.nowMs ?? now,
    urgent: extra.urgent,
  });

describe('resolvePushTargets', () => {
  it('household push reaches active members', () => {
    expect(household()).toEqual({ lineUserIds: ['U1', 'U2', 'U3'], deferred: [] });
  });

  it('revoked member excluded', () => {
    repo.revokeMember({ householdId: hh, targetUserId: 2, actorUserId: 1, now });
    expect(household().lineUserIds).toEqual(['U1', 'U3']);
  });

  it('opted-out member excluded', () => {
    repo.updatePreferences(3, { receiveHouseholdPush: false });
    expect(household().lineUserIds).toEqual(['U1', 'U2']);
  });

  it('quiet hours defer unless urgent', () => {
    repo.updatePreferences(2, { quietStart: '22:00', quietEnd: '07:00' });
    expect(household({ nowMs: quietNow })).toEqual({ lineUserIds: ['U1', 'U3'], deferred: [2] });
    expect(household({ nowMs: quietNow, urgent: true }).lineUserIds).toEqual(['U1', 'U2', 'U3']);
  });

  it('personal scope defers in quiet hours', () => {
    repo.updatePreferences(2, { quietStart: '22:00', quietEnd: '07:00' });
    const input = { scope: 'personal' as const, userId: 2, channelId: CH, nowMs: quietNow };
    expect(resolvePushTargets(db, input)).toEqual({ lineUserIds: [], deferred: [2] });
    expect(resolvePushTargets(db, { ...input, urgent: true })).toEqual({ lineUserIds: ['U2'], deferred: [] });
  });

  it('user without household', () => {
    expect(household({ userId: 4 })).toEqual({ lineUserIds: [], deferred: [] });
  });

  it('member without LINE binding is skipped and not deferred', () => {
    db.prepare(`DELETE FROM line_user WHERE app_user_id = 3`).run();
    expect(household()).toEqual({ lineUserIds: ['U1', 'U2'], deferred: [] });
  });

  it('binding on another channel is ignored', () => {
    db.prepare(`UPDATE line_user SET channel_id = 'other' WHERE app_user_id = 3`).run();
    expect(household().lineUserIds).toEqual(['U1', 'U2']);
  });

  it('withdrawn consent excluded', () => {
    consent.record({ userId: 2, docKey: 'privacy_notice', version: 'v1', action: 'withdraw', actedBy: 2, channel: 'web', now });
    expect(household().lineUserIds).toEqual(['U1', 'U3']);
    expect(resolvePushTargets(db, { scope: 'personal', userId: 2, channelId: CH, nowMs: now, urgent: true })).toEqual({
      lineUserIds: [],
      deferred: [],
    });
  });

  it('outdated but not withdrawn still included', () => {
    consent.publish({ docKey: 'privacy_notice', version: 'v1', title: 't', body: 'b', effectiveAt: 0 });
    consent.publish({ docKey: 'privacy_notice', version: 'v2', title: 't', body: 'b', effectiveAt: 1 });
    consent.record({ userId: 1, docKey: 'privacy_notice', version: 'v1', action: 'accept', actedBy: 1, channel: 'web', now });
    expect(household().lineUserIds).toContain('U1');
  });
});
