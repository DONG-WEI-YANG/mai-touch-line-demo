import { TRPCError } from '@trpc/server';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { adminProcedure, residentProcedure, staffProcedure, router } from '../_core/trpc';
import { dbManager } from '../database/adapter';
import { HouseholdError, makeHouseholdRepo, type HouseholdRepo } from '../household-repo';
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
      return mapErrors(() =>
        repo.revokeMember({
          householdId: membership.householdId,
          targetUserId: input.targetUserId,
          actorUserId: ctx.user.id,
          now: Date.now(),
        }),
      );
    }),

  preferences: residentProcedure.query(({ ctx }) => getRepo().getPreferences(ctx.user.id)),

  updatePreferences: residentProcedure
    .input(
      z.object({
        shareRecordsWithHousehold: z.boolean().optional(),
        receiveHouseholdPush: z.boolean().optional(),
        kidMode: z.boolean().optional(),
        quietStart: z.string().nullable().optional(),
        quietEnd: z.string().nullable().optional(),
      }),
    )
    .mutation(({ ctx, input }) => mapErrors(() => getRepo().updatePreferences(ctx.user.id, input))),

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
    .mutation(({ ctx, input }) => {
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
    .mutation(({ ctx, input }) => {
      const consent = getConsent();
      const now = Date.now();
      const versions = input.docKeys.map((docKey) => {
        const version = consent.current(docKey, now)?.version;
        if (!version) throw new TRPCError({ code: 'PRECONDITION_FAILED', message: NOT_PUBLISHED });
        return { docKey, version };
      });
      // All withdraw rows succeed or fail together.
      getDb().transaction(() => {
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
    .mutation(({ input }) => ({
      id: mapErrors(() =>
        getRepo().createHousehold({
          communityId: input.communityId,
          unitId: input.unitId ?? null,
          name: input.name,
          managerUserId: input.managerUserId,
        }),
      ),
    })),
});
