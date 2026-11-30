import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'fs';
import { makeHouseholdRepo, type HouseholdRepo } from '../src/server/household-repo';

const SQL_021 = fs.readFileSync('migrations/sqlite/0021_households.sql', 'utf8');

let db: Database.Database;
let repo: HouseholdRepo;
let communityId: number;

beforeEach(() => {
  db = new Database(':memory:');
  db.prepare(`CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, role TEXT)`).run();
  db.prepare(
    `INSERT INTO users (id, name, role) VALUES (1,'Alice','resident'),(2,'Bob','resident'),(3,'Kid','resident'),(4,'Carol','resident'),(9,'Admin','admin')`,
  ).run();
  for (const stmt of SQL_021.split(';').map((s) => s.trim()).filter(Boolean)) {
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
