import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'fs';
import { makeHouseholdRepo, HouseholdError, type HouseholdRepo } from '../src/server/household-repo';
import {
  DEFAULT_PREFERENCES,
  canViewMemberRecord,
  isInQuietHours,
} from '../src/shared/household-privacy';
import type { MemberPreferences } from '../src/shared/household-types';

const prefs = (over: Partial<MemberPreferences> = {}): MemberPreferences => ({
  ...DEFAULT_PREFERENCES,
  ...over,
});

describe('canViewMemberRecord', () => {
  const owner = (share: boolean, householdId: number | null = 1) => ({
    userId: 2,
    householdId,
    prefs: prefs({ shareRecordsWithHousehold: share }),
  });

  it('owner can always view own records', () => {
    expect(
      canViewMemberRecord({ userId: 2, householdId: null, memberRole: null }, owner(false)),
    ).toBe(true);
  });
  it('same household without consent is hidden, managers included', () => {
    expect(
      canViewMemberRecord({ userId: 1, householdId: 1, memberRole: 'manager' }, owner(false)),
    ).toBe(false);
    expect(
      canViewMemberRecord({ userId: 3, householdId: 1, memberRole: 'member' }, owner(false)),
    ).toBe(false);
  });
  it('same household with consent is visible', () => {
    expect(
      canViewMemberRecord({ userId: 1, householdId: 1, memberRole: 'manager' }, owner(true)),
    ).toBe(true);
  });
  it('different household is hidden even with consent', () => {
    expect(
      canViewMemberRecord({ userId: 5, householdId: 7, memberRole: 'manager' }, owner(true)),
    ).toBe(false);
  });
  it('viewer without household is hidden', () => {
    expect(
      canViewMemberRecord({ userId: 5, householdId: null, memberRole: null }, owner(true)),
    ).toBe(false);
  });
  it('owner without household is hidden from others', () => {
    expect(
      canViewMemberRecord({ userId: 5, householdId: null, memberRole: null }, owner(true, null)),
    ).toBe(false);
  });
});

describe('isInQuietHours', () => {
  const taipei = (h: number, m: number) => Date.UTC(2026, 10, 30, h - 8, m);
  const night = prefs({ quietStart: '22:00', quietEnd: '07:00' });

  it('handles windows crossing midnight', () => {
    expect(isInQuietHours(night, taipei(23, 30))).toBe(true);
    expect(isInQuietHours(night, taipei(6, 59))).toBe(true);
    expect(isInQuietHours(night, taipei(7, 0))).toBe(false);
    expect(isInQuietHours(night, taipei(12, 0))).toBe(false);
  });
  it('handles same-day windows', () => {
    const p = prefs({ quietStart: '13:00', quietEnd: '14:00' });
    expect(isInQuietHours(p, taipei(13, 30))).toBe(true);
    expect(isInQuietHours(p, taipei(14, 0))).toBe(false);
  });
  it('uses Taipei time, not UTC', () => {
    // 15:00 UTC is 23:00 Taipei
    expect(isInQuietHours(night, Date.UTC(2026, 10, 30, 15, 0))).toBe(true);
  });
  it('returns false when a bound is null', () => {
    expect(isInQuietHours(prefs(), taipei(23, 0))).toBe(false);
    expect(isInQuietHours(prefs({ quietStart: '22:00' }), taipei(23, 0))).toBe(false);
    expect(isInQuietHours(prefs({ quietEnd: '07:00' }), taipei(23, 0))).toBe(false);
  });
});

describe('preferences repo', () => {
  let db: Database.Database;
  let repo: HouseholdRepo;
  beforeEach(() => {
    db = new Database(':memory:');
    db.prepare(`CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, role TEXT)`).run();
    db.prepare(`INSERT INTO users (id, name, role) VALUES (1,'Alice','resident')`).run();
    const sql = ['0021_households.sql', '0022_legal_consents.sql']
      .map((f) => fs.readFileSync(`migrations/sqlite/${f}`, 'utf8'))
      .join('\n');
    for (const stmt of sql.split(';').map((s) => s.trim()).filter(Boolean)) db.prepare(stmt).run();
    repo = makeHouseholdRepo(db);
  });

  it('returns defaults when no row exists', () => {
    expect(repo.getPreferences(1)).toEqual(DEFAULT_PREFERENCES);
  });
  it('rejects invalid quiet times', () => {
    expect(() => repo.updatePreferences(1, { quietStart: '25:00' })).toThrow(HouseholdError);
    expect(() => repo.updatePreferences(1, { quietEnd: '07:60' })).toThrow(HouseholdError);
    expect(() => repo.updatePreferences(1, { quietEnd: '7:00' })).toThrow(HouseholdError);
    expect(repo.getPreferences(1)).toEqual(DEFAULT_PREFERENCES);
  });
  it('round-trips a valid update and merges later patches', () => {
    const a = repo.updatePreferences(1, {
      shareRecordsWithHousehold: true,
      quietStart: '22:00',
      quietEnd: '07:00',
      kidMode: true,
    });
    expect(a).toEqual({
      shareRecordsWithHousehold: true,
      receiveHouseholdPush: true,
      quietStart: '22:00',
      quietEnd: '07:00',
      kidMode: true,
    });
    const b = repo.updatePreferences(1, { receiveHouseholdPush: false });
    expect(b).toEqual({ ...a, receiveHouseholdPush: false });
    expect(repo.getPreferences(1)).toEqual(b);
  });
  it('null clears quiet hours', () => {
    repo.updatePreferences(1, { quietStart: '22:00', quietEnd: '07:00' });
    const p = repo.updatePreferences(1, { quietStart: null, quietEnd: null });
    expect(p.quietStart).toBeNull();
    expect(p.quietEnd).toBeNull();
  });
});
