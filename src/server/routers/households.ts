import { TRPCError } from '@trpc/server';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { adminProcedure, residentProcedure, staffProcedure, router } from '../_core/trpc';
import { dbManager } from '../database/adapter';
import { HouseholdError, makeHouseholdRepo, type HouseholdRepo, type MemberRow } from '../household-repo';
import { makeConsentRepo, type ConsentRepo } from '../consent-repo';
import { DOC_KEYS, JOIN_REQUIRED_DOCS, type DocKey } from '../../shared/consent-types';

let cachedRepo: HouseholdRepo | null = null;
let cachedConsent: ConsentRepo | null = null;
let cachedDb: Database.Database | null = null;

function unavailable(err: unknown): never {
  throw new TRPCError({
    code: 'PRECONDITION_FAILED',
    message: `Households not available: ${(err as Error).message}`,
  });
}

function getDb(): Database.Database {
  if (cachedDb) return cachedDb;
  try {
    cachedDb = dbManager.getRawSqlite();
    return cachedDb;
  } catch (err) {
    return unavailable(err);
  }
}

function getRepo(): HouseholdRepo {
  if (cachedRepo) return cachedRepo;
  try {
    cachedRepo = makeHouseholdRepo(getDb());
    return cachedRepo;
  } catch (err) {
    return unavailable(err);
  }
}

function getConsent(): ConsentRepo {
  if (cachedConsent) return cachedConsent;
  try {
    cachedConsent = makeConsentRepo(getDb());
    return cachedConsent;
  } catch (err) {
    return unavailable(err);
  }
}

export function resetHouseholdRepoForTests(): void { cachedRepo = null; }
export function setHouseholdRepoForTests(repo: HouseholdRepo): void { cachedRepo = repo; }
export function resetConsentRepoForTests(): void { cachedConsent = null; cachedDb = null; }
export function setConsentRepoForTests(repo: ConsentRepo, db: Database.Database): void {
  cachedConsent = repo;
  cachedDb = db;
}

/** Maps repo errors onto tRPC errors with the same code. */
function mapErrors<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof HouseholdError) throw new TRPCError({ code: err.code, message: err.message });
    if (String((err as { code?: string }).code ?? '').startsWith('SQLITE_CONSTRAINT')) {
      throw new TRPCError({ code: 'CONFLICT', message: '資料已存在或關聯不正確' });
    }
    throw err;
  }
}

const NOT_PUBLISHED = '條款尚未正式發布';
const STALE_CONSENT = '請先閱讀並同意最新版個資告知與服務說明';
const CHILD_CONSENT = '兒童帳號的同意由法定代理人管理';

const constraintCode = (err: unknown) => String((err as { code?: string }).code ?? '');

/**
 * An active non-child member must hold current consent to change the household.
 * No membership means no gate here: each procedure keeps its own no-household behaviour.
 * A child is covered by the guardian consent recorded on the invite.
 */
function requireCurrentConsent(membership: MemberRow | null, now: number): void {
  if (!membership || membership.memberRole === 'child') return;
  if (!getConsent().hasCurrent(membership.userId, JOIN_REQUIRED_DOCS, now)) {
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: STALE_CONSENT });
  }
}

/**
 * True when every key present only turns sharing or household push off.
 * An empty patch is not a reduction, so it stays behind the consent check.
 */
function isPrivacyReducing(patch: Record<string, unknown>): boolean {
  const present = Object.entries(patch).filter(([, v]) => v !== undefined);
  return (
    present.length > 0 &&
    present.every(
      ([k, v]) => (k === 'shareRecordsWithHousehold' || k === 'receiveHouseholdPush') && v === false,
    )
  );
}

/** A child's consent is given and withdrawn by the guardian, never by the child. */
function rejectChildConsentChange(userId: number): void {
  if (getRepo().activeMembership(userId)?.memberRole === 'child') {
    throw new TRPCError({ code: 'FORBIDDEN', message: CHILD_CONSENT });
  }
}

/** Current version of each doc. A missing document, or a draft under production, blocks. */
function requireReleasedVersions(keys: DocKey[], now: number): Record<string, string> {
  const consent = getConsent();
  const production = process.env.APP_PROFILE === 'production';
  const out: Record<string, string> = {};
  for (const key of keys) {
    const version = consent.current(key, now)?.version;
    if (!version || (production && version.startsWith('draft-'))) {
      throw new TRPCError({ code: 'PRECONDITION_FAILED', message: NOT_PUBLISHED });
    }
    out[key] = version;
  }
  return out;
}

const joinDocSchema = z.enum(['privacy_notice', 'service_terms']);
const docKeySchema = z.enum(['privacy_notice', 'service_terms', 'child_guardian']);

export const householdsRouter = router({
  mine: residentProcedure.query(({ ctx }) => {
    const repo = getRepo();
    const membership = repo.activeMembership(ctx.user.id);
    if (!membership) return { household: null, myRole: null, members: [], consentRequired: false };
    const household = getDb()
      .prepare(`SELECT id, name, community_id AS communityId FROM households WHERE id = ?`)
      .get(membership.householdId) as { id: number; name: string; communityId: number };
    const members = repo.members(membership.householdId).filter((m) => m.status === 'active');
    const consentRequired =
      membership.memberRole !== 'child' &&
      !getConsent().hasCurrent(ctx.user.id, JOIN_REQUIRED_DOCS, Date.now());
    return { household, myRole: membership.memberRole, members, consentRequired };
  }),

  createInvite: residentProcedure
    .input(
      z.object({
        memberRole: z.enum(['manager', 'member', 'child']),
        guardianConfirmed: z.boolean().optional(),
      }),
    )
    .mutation(({ ctx, input }) => {
      const repo = getRepo();
      const membership = repo.activeMembership(ctx.user.id);
      if (!membership) throw new TRPCError({ code: 'NOT_FOUND', message: '尚未加入任何家戶' });
      const now = Date.now();
      requireCurrentConsent(membership, now);
      let guardianConsentVersion: string | undefined;
      if (input.memberRole === 'child' && input.guardianConfirmed === true) {
        guardianConsentVersion = requireReleasedVersions(['child_guardian'], now).child_guardian;
      }
      return mapErrors(() =>
        repo.createInvite({
          householdId: membership.householdId,
          memberRole: input.memberRole,
          createdBy: ctx.user.id,
          now,
          guardianConfirmed: input.guardianConfirmed,
          guardianConsentVersion,
        }),
      );
    }),

  redeemInvite: residentProcedure
    .input(
      z.object({
        code: z.string().length(8).transform((c) => c.toUpperCase()),
        accepted: z.object({ privacy_notice: z.string(), service_terms: z.string() }),
      }),
    )
    .mutation(({ ctx, input }) => {
      const repo = getRepo();
      const consent = getConsent();
      const now = Date.now();
      // One transaction: any throw rolls back the claim, the member row and the consent rows.
      return mapErrors(() =>
        getDb().transaction(() => {
          const member = repo.redeemInvite({ code: input.code, userId: ctx.user.id, now });
          if (member.memberRole === 'child') {
            // The guardian consent recorded on the invite covers the child.
            requireReleasedVersions(['child_guardian'], now);
            return member;
          }
          const current = requireReleasedVersions(JOIN_REQUIRED_DOCS, now);
          for (const key of JOIN_REQUIRED_DOCS) {
            if (input.accepted[key as 'privacy_notice' | 'service_terms'] !== current[key]) {
              throw new TRPCError({ code: 'PRECONDITION_FAILED', message: STALE_CONSENT });
            }
          }
          for (const key of JOIN_REQUIRED_DOCS) {
            consent.record({
              userId: ctx.user.id,
              docKey: key,
              version: current[key],
              action: 'accept',
              actedBy: ctx.user.id,
              channel: 'web',
              now,
            });
          }
          return member;
        })(),
      );
    }),

  revokeMember: residentProcedure
    .input(z.object({ targetUserId: z.number().int().positive() }))
    .mutation(({ ctx, input }) => {
      const repo = getRepo();
      const membership = repo.activeMembership(ctx.user.id);
      if (!membership) throw new TRPCError({ code: 'NOT_FOUND', message: '尚未加入任何家戶' });
      const inOwnHousehold = repo
        .members(membership.householdId)
        .some((m) => m.status === 'active' && m.userId === input.targetUserId);
      if (!inOwnHousehold) {
        throw new TRPCError({ code: 'FORBIDDEN', message: '只能管理自己家戶的成員' });
      }
      const now = Date.now();
      // Leaving is always allowed, even without current consent.
      if (input.targetUserId !== ctx.user.id) requireCurrentConsent(membership, now);
      return mapErrors(() =>
        repo.revokeMember({
          householdId: membership.householdId,
          targetUserId: input.targetUserId,
          actorUserId: ctx.user.id,
          now,
        }),
      );
    }),

  preferences: residentProcedure.query(({ ctx }) => getRepo().getPreferences(ctx.user.id)),

  // kidMode is not accepted here: it is set when a child joins and the child cannot change it.
  updatePreferences: residentProcedure
    .input(
      z.object({
        shareRecordsWithHousehold: z.boolean().optional(),
        receiveHouseholdPush: z.boolean().optional(),
        quietStart: z.string().nullable().optional(),
        quietEnd: z.string().nullable().optional(),
      }),
    )
    .mutation(({ ctx, input }) => {
      const repo = getRepo();
      // Turning sharing or push off never requires agreeing to terms first.
      if (!isPrivacyReducing(input)) requireCurrentConsent(repo.activeMembership(ctx.user.id), Date.now());
      return mapErrors(() => repo.updatePreferences(ctx.user.id, input));
    }),

  legalDocuments: residentProcedure.query(() => {
    const now = Date.now();
    const consent = getConsent();
    return DOC_KEYS.flatMap((docKey) => {
      const doc = consent.current(docKey, now);
      return doc ? [{ docKey, version: doc.version, title: doc.title, body: doc.body }] : [];
    });
  }),

  consentStatus: residentProcedure.query(({ ctx }) => getConsent().status(ctx.user.id, Date.now())),

  acceptConsent: residentProcedure
    .input(
      z.object({
        accepted: z.array(z.object({ docKey: joinDocSchema, version: z.string() })).min(1).max(2),
      }),
    )
    .mutation(({ ctx, input }) =>
      mapErrors(() => {
        rejectChildConsentChange(ctx.user.id);
        const consent = getConsent();
        const now = Date.now();
        const current = requireReleasedVersions(
          [...new Set(input.accepted.map((a) => a.docKey))],
          now,
        );
        if (input.accepted.some((a) => a.version !== current[a.docKey])) {
          throw new TRPCError({ code: 'PRECONDITION_FAILED', message: STALE_CONSENT });
        }
        getDb().transaction(() => {
          for (const a of input.accepted) {
            consent.record({
              userId: ctx.user.id,
              docKey: a.docKey,
              version: a.version,
              action: 'accept',
              actedBy: ctx.user.id,
              channel: 'web',
              now,
            });
          }
        })();
        return consent.status(ctx.user.id, now);
      }),
    ),

  withdrawConsent: residentProcedure
    .input(
      z.object({
        docKeys: z
          .array(joinDocSchema)
          .min(1)
          .max(2)
          .refine((keys) => new Set(keys).size === keys.length, '文件不可重複'),
      }),
    )
    .mutation(({ ctx, input }) =>
      mapErrors(() => {
        rejectChildConsentChange(ctx.user.id);
        const consent = getConsent();
        const now = Date.now();
        const versions = input.docKeys.map((docKey) => {
          const version = consent.current(docKey, now)?.version;
          if (!version) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: NOT_PUBLISHED });
          return { docKey, version };
        });
        // All withdraw rows, and the sharing reset, succeed or fail together.
        getDb().transaction(() => {
          // Without the privacy notice there is no basis for sharing records with the household.
          if (input.docKeys.includes('privacy_notice')) getRepo().resetSharingConsent(ctx.user.id);
          for (const { docKey, version } of versions) {
            consent.record({
              userId: ctx.user.id,
              docKey,
              version,
              action: 'withdraw',
              actedBy: ctx.user.id,
              channel: 'web',
              now,
            });
          }
        })();
        return consent.status(ctx.user.id, now);
      }),
    ),

  publishLegalDocument: adminProcedure
    .input(
      z.object({
        docKey: docKeySchema,
        version: z.string().min(1).max(64).regex(/^[A-Za-z0-9._-]+$/),
        title: z.string().min(1).max(200),
        body: z.string().min(1).max(20000),
        effectiveAt: z.number().int().nonnegative().optional(),
      }),
    )
    .mutation(({ input }) => {
      const now = Date.now();
      const effectiveAt = input.effectiveAt ?? now;
      if (effectiveAt < now - 60000) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: '生效時間不可早於現在' });
      }
      return mapErrors(() => {
        try {
          getConsent().publish({ docKey: input.docKey, version: input.version, title: input.title, body: input.body, effectiveAt });
        } catch (err) {
          if (constraintCode(err) === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
            throw new TRPCError({ code: 'CONFLICT', message: '此版本已存在' });
          }
          throw err;
        }
        return { docKey: input.docKey, version: input.version, effectiveAt };
      });
    }),

  createCommunity: adminProcedure
    .input(
      z.object({
        code: z.string().min(2).max(32).regex(/^[A-Z0-9-]+$/),
        name: z.string().min(1).max(100),
      }),
    )
    .mutation(({ input }) =>
      mapErrors(() => {
        try {
          return { id: getRepo().createCommunity({ code: input.code, name: input.name }) };
        } catch (err) {
          if (constraintCode(err) === 'SQLITE_CONSTRAINT_UNIQUE') {
            throw new TRPCError({ code: 'CONFLICT', message: '社區代碼已存在' });
          }
          throw err;
        }
      }),
    ),

  listCommunities: staffProcedure.query(
    () =>
      getDb().prepare(`SELECT id, code, name FROM communities ORDER BY id`).all() as Array<{
        id: number;
        code: string;
        name: string;
      }>,
  ),

  list: staffProcedure
    .input(z.object({ communityId: z.number().int().positive() }))
    .query(({ input }) =>
      getDb()
        .prepare(
          `SELECT h.id, h.name, h.unit_id AS unitId, h.community_id AS communityId,
                  (SELECT COUNT(*) FROM household_members m
                   WHERE m.household_id = h.id AND m.status = 'active') AS activeMembers
           FROM households h WHERE h.community_id = ? ORDER BY h.id`,
        )
        .all(input.communityId) as Array<{
        id: number;
        name: string;
        unitId: number | null;
        communityId: number;
        activeMembers: number;
      }>,
    ),

  createHousehold: adminProcedure
    .input(
      z.object({
        communityId: z.number().int().positive(),
        unitId: z.number().int().positive().nullish(),
        name: z.string().min(1).max(100),
        managerUserId: z.number().int().positive(),
      }),
    )
    .mutation(({ input }) => {
      const manager = getDb().prepare(`SELECT role FROM users WHERE id = ?`).get(input.managerUserId) as
        | { role: string }
        | undefined;
      if (!manager) throw new TRPCError({ code: 'NOT_FOUND', message: '找不到此使用者' });
      if (manager.role !== 'resident') {
        throw new TRPCError({ code: 'BAD_REQUEST', message: '家戶管理者必須是住戶帳號' });
      }
      return {
        id: mapErrors(() =>
          getRepo().createHousehold({
            communityId: input.communityId,
            unitId: input.unitId ?? null,
            name: input.name,
            managerUserId: input.managerUserId,
          }),
        ),
      };
    }),
});
