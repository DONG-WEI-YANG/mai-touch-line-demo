import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'fs';
import {
  makeConsentRepo,
  seedDraftLegalDocuments,
  type ConsentRepo,
} from '../src/server/consent-repo';

const SQL_021 = fs.readFileSync('migrations/sqlite/0021_households.sql', 'utf8');
const SQL_022 = fs.readFileSync('migrations/sqlite/0022_legal_consents.sql', 'utf8');
const now = Date.UTC(2026, 10, 30, 2, 0);

let db: Database.Database;
let repo: ConsentRepo;

const doc = (version: string, effectiveAt: number) => ({
  docKey: 'privacy_notice' as const,
  version,
  title: `T ${version}`,
  body: `B ${version}`,
  effectiveAt,
});
const accept = (version: string, action: 'accept' | 'withdraw' = 'accept') =>
  repo.record({ userId: 1, docKey: 'privacy_notice', version, action, actedBy: 1, channel: 'web', now });

beforeEach(() => {
  db = new Database(':memory:');
  db.prepare(`CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, role TEXT)`).run();
  db.prepare(`INSERT INTO users (id, name, role) VALUES (1,'Alice','resident'),(2,'Bob','resident')`).run();
  for (const stmt of [SQL_021, SQL_022].join('\n').split(';').map((s) => s.trim()).filter(Boolean)) {
    db.prepare(stmt).run();
  }
  repo = makeConsentRepo(db);
});

const savedProfile = process.env.APP_PROFILE;
afterEach(() => {
  if (savedProfile === undefined) delete process.env.APP_PROFILE;
  else process.env.APP_PROFILE = savedProfile;
});

describe('ConsentRepo', () => {
  it('current picks the latest effective version', () => {
    repo.publish(doc('v1', now - 1000));
    repo.publish(doc('v2', now + 1000));
    expect(repo.current('privacy_notice', now)?.version).toBe('v1');
    expect(repo.current('privacy_notice', now + 2000)?.version).toBe('v2');
    expect(repo.current('service_terms', now)).toBeNull();
  });

  it('status reflects accept then a new version', () => {
    repo.publish(doc('v1', now - 1000));
    accept('v1');
    const s1 = repo.status(1, now).find((s) => s.docKey === 'privacy_notice')!;
    expect(s1).toMatchObject({ currentVersion: 'v1', acceptedVersion: 'v1', upToDate: true, withdrawn: false });
    repo.publish(doc('v2', now + 1000));
    const s2 = repo.status(1, now + 2000).find((s) => s.docKey === 'privacy_notice')!;
    expect(s2).toMatchObject({ currentVersion: 'v2', acceptedVersion: 'v1', upToDate: false });
    expect(repo.status(1, now)).toHaveLength(3);
  });

  it('withdraw is a new row', () => {
    repo.publish(doc('v1', now - 1000));
    accept('v1');
    expect(repo.hasCurrent(1, ['privacy_notice'], now)).toBe(true);
    accept('v1', 'withdraw');
    expect(repo.isWithdrawn(1, 'privacy_notice')).toBe(true);
    expect(repo.status(1, now).find((s) => s.docKey === 'privacy_notice')!.withdrawn).toBe(true);
    expect(repo.hasCurrent(1, ['privacy_notice'], now)).toBe(false);
    const { n } = db.prepare(`SELECT COUNT(*) AS n FROM consent_records`).get() as { n: number };
    expect(n).toBe(2);
  });

  it('status reports when the current acceptance was recorded', () => {
    repo.publish(doc('v1', now - 1000));
    const at = (): number | null => repo.status(1, now).find((x) => x.docKey === 'privacy_notice')!.acceptedAt;
    expect(at()).toBeNull();
    accept('v1');
    expect(at()).toBe(now);
    accept('v1', 'withdraw');
    expect(at()).toBeNull();
  });

  it('duplicate publish rejected', () => {
    repo.publish(doc('v1', now));
    expect(() => repo.publish(doc('v1', now + 5))).toThrow();
  });

  it('seedDraftLegalDocuments is idempotent', () => {
    seedDraftLegalDocuments(repo, now);
    seedDraftLegalDocuments(repo, now);
    const rows = db.prepare(`SELECT version, title, body FROM legal_documents`).all() as {
      version: string;
      title: string;
      body: string;
    }[];
    expect(rows).toHaveLength(3);
    for (const r of rows) {
      expect(r.version).toBe('draft-2026-11-30');
      expect(r.title.endsWith('（草案，待法務審閱）')).toBe(true);
    }
    expect(repo.current('privacy_notice', now)?.body).toContain('[蒐集主體名稱]');
  });

  it('seedDraftLegalDocuments never replaces a published document', () => {
    repo.publish(doc('v1', now - 1000));
    seedDraftLegalDocuments(repo, now);
    seedDraftLegalDocuments(repo, now + 5000);
    expect(repo.current('privacy_notice', now + 10000)?.version).toBe('v1');
    expect(repo.current('service_terms', now + 10000)?.version).toBe('draft-2026-11-30');
    expect(repo.current('child_guardian', now + 10000)?.version).toBe('draft-2026-11-30');
    const { n } = db.prepare(`SELECT COUNT(*) AS n FROM legal_documents`).get() as { n: number };
    expect(n).toBe(3);
  });

  it('seedDraftLegalDocuments publishes nothing under production', () => {
    process.env.APP_PROFILE = 'production';
    seedDraftLegalDocuments(repo, now);
    const { n } = db.prepare(`SELECT COUNT(*) AS n FROM legal_documents`).get() as { n: number };
    expect(n).toBe(0);
  });

  it('seedDraftLegalDocuments surfaces unexpected publish failures', () => {
    const broken = { ...repo, publish: () => { throw Object.assign(new Error('boom'), { code: 'SQLITE_CONSTRAINT_CHECK' }); } } as ConsentRepo;
    expect(() => seedDraftLegalDocuments(broken, now)).toThrow('boom');
  });
});
