/**
 * 示範家戶建置(S1):一個社區、一戶、一位管理者、一位成員、一位兒童。
 *
 * 只吃 raw SQLite 連線,所以 showcase.seed 服務與 scripts/seed-showcase.ts 共用。
 * 冪等:社區以 code、家戶以 (community_id, unit_id)、成員以「本戶有效成員」、
 * 同意紀錄以 (user, doc) 是否已有 accept 判斷,重跑不會多出任何一列。
 *
 * 法務文字是草案(draft-),production 下會擋加入;示範環境不受影響。
 * 草案只在該份文件完全沒有任何版本時發布,不會蓋掉已發布的正式版本;production 下完全不發布。
 */
import type Database from "better-sqlite3";

import { makeConsentRepo, seedDraftLegalDocuments } from "../consent-repo";
import { makeHouseholdRepo } from "../household-repo";
import { JOIN_REQUIRED_DOCS, type DocKey } from "../../shared/consent-types";
import {
  SHOWCASE_COMMUNITY,
  SHOWCASE_HOUSEHOLD_CHILD,
  SHOWCASE_HOUSEHOLD_MEMBER,
  SHOWCASE_HOUSEHOLD_NAME,
} from "./showcaseSeedData";

export type ShowcaseHouseholdResult = {
  communityId: number;
  householdId: number;
  managerUserId: number;
  memberUserId: number;
  childUserId: number;
};

type SeedUser = { email: string; openId: string; name: string; role: string; tier: string };

function ensureUser(db: Database.Database, spec: SeedUser, unitId: number): number {
  db.prepare(
    `INSERT OR IGNORE INTO users (openId, name, email, role, unitId, tier, loginMethod)
     VALUES (?, ?, ?, ?, ?, ?, 'showcase')`,
  ).run(spec.openId, spec.name, spec.email, spec.role, unitId, spec.tier);
  return (db.prepare(`SELECT id FROM users WHERE openId = ?`).get(spec.openId) as { id: number }).id;
}

export function seedShowcaseHousehold(
  db: Database.Database,
  input: { managerUserId: number; unitId: number; now: number },
): ShowcaseHouseholdResult {
  const households = makeHouseholdRepo(db);
  const consent = makeConsentRepo(db);

  return db.transaction((): ShowcaseHouseholdResult => {
    seedDraftLegalDocuments(consent, input.now);

    db.prepare(`INSERT OR IGNORE INTO communities (code, name) VALUES (?, ?)`).run(
      SHOWCASE_COMMUNITY.code,
      SHOWCASE_COMMUNITY.name,
    );
    const communityId = (
      db.prepare(`SELECT id FROM communities WHERE code = ?`).get(SHOWCASE_COMMUNITY.code) as { id: number }
    ).id;

    const found = db
      .prepare(`SELECT id FROM households WHERE community_id = ? AND unit_id = ?`)
      .get(communityId, input.unitId) as { id: number } | undefined;
    const householdId =
      found?.id ??
      households.createHousehold({
        communityId,
        unitId: input.unitId,
        name: SHOWCASE_HOUSEHOLD_NAME,
        managerUserId: input.managerUserId,
      });

    const memberUserId = ensureUser(db, SHOWCASE_HOUSEHOLD_MEMBER, input.unitId);
    const childUserId = ensureUser(db, SHOWCASE_HOUSEHOLD_CHILD, input.unitId);

    const isActiveHere = db.prepare(
      `SELECT 1 FROM household_members WHERE household_id = ? AND user_id = ? AND status = 'active'`,
    );
    const addMember = db.prepare(
      `INSERT INTO household_members (household_id, user_id, member_role) VALUES (?, ?, ?)`,
    );
    for (const [userId, role] of [
      [memberUserId, "member"],
      [childUserId, "child"],
    ] as const) {
      if (!isActiveHere.get(householdId, userId)) addMember.run(householdId, userId, role);
    }

    // 同意紀錄只補沒有過的列;append-only,不改既有列。
    const hasAccepted = db.prepare(
      `SELECT 1 FROM consent_records WHERE user_id = ? AND doc_key = ? AND action = 'accept'`,
    );
    // 沒有現行文件(production 下不發布草案)時略過該份,不丟錯。
    const accept = (userId: number, docKey: DocKey, actedBy: number) => {
      if (hasAccepted.get(userId, docKey)) return;
      const version = consent.current(docKey, input.now)?.version;
      if (!version) return;
      consent.record({ userId, docKey, version, action: "accept", actedBy, channel: "admin", now: input.now });
    };
    for (const userId of [input.managerUserId, memberUserId]) {
      for (const docKey of JOIN_REQUIRED_DOCS) accept(userId, docKey, userId);
    }
    accept(childUserId, "child_guardian", input.managerUserId);

    // 與兌換兒童邀請碼相同:兒童一律開啟兒童模式。
    if (!households.getPreferences(childUserId).kidMode) {
      households.updatePreferences(childUserId, { kidMode: true });
    }

    return { communityId, householdId, managerUserId: input.managerUserId, memberUserId, childUserId };
  })();
}
