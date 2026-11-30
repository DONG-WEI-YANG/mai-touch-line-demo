/**
 * 四個展示情境的定義與可執行性判定。
 *
 * 最關鍵的一條規則:哪些情境在前置條件缺席時仍可演(標示模擬),哪些必須擋下。
 * 分界是「客戶看到的東西是不是真的發生了」——
 *   語音預約沒有硬體照樣是真的預約 → 可演
 *   語音開燈沒有硬體時燈不會亮,但系統狀態確實改變 → 可演,但必須標示模擬設備
 *   LINE 沒設定就推不出訊息,客戶手機不會響 → 擋下,不演假的
 */
import Database from "better-sqlite3";
import fs from "fs";
import { describe, expect, it } from "vitest";

import { makeConsentRepo } from "../src/server/consent-repo";
import { makeHouseholdRepo } from "../src/server/household-repo";
import { seedShowcaseHousehold } from "../src/server/services/showcaseHouseholdSeed";
import { JOIN_REQUIRED_DOCS } from "../src/shared/consent-types";

import {
  SHOWCASE_SCENARIOS,
  scenarioAvailability,
  showcaseBlockReason,
  type ShowcaseReadiness,
} from "../src/lib/showcase-scenarios";

const ready: ShowcaseReadiness = { resident: true, hardware: true, line: true };
const find = (id: string) => SHOWCASE_SCENARIOS.find((s) => s.id === id)!;

describe("SHOWCASE_SCENARIOS", () => {
  it("四個情境對齊簡報階段 1 的四張卡,且順序固定", () => {
    expect(SHOWCASE_SCENARIOS.map((s) => s.id)).toEqual([
      "voice-booking",
      "voice-device",
      "mobile-handoff",
      "line-push",
    ]);
  });

  it("每個情境都帶著業務照唸的話術與客戶看得到的證據", () => {
    for (const s of SHOWCASE_SCENARIOS) {
      expect(s.title.length).toBeGreaterThan(0);
      expect(s.script.length).toBeGreaterThan(0);
      expect(s.proof.length).toBeGreaterThan(0);
    }
  });
});

describe("scenarioAvailability", () => {
  it("前置條件齊備時全部可演,且沒有降級標示", () => {
    for (const s of SHOWCASE_SCENARIOS) {
      const a = scenarioAvailability(s, ready);
      expect(a.runnable).toBe(true);
      expect(a.degraded).toBeUndefined();
    }
  });

  it("沒有示範住戶時,所有情境都擋下", () => {
    const readiness = { ...ready, resident: false };
    for (const s of SHOWCASE_SCENARIOS) {
      const a = scenarioAvailability(s, readiness);
      expect(a.runnable).toBe(false);
      expect(a.blockedReason).toContain("示範住戶");
    }
  });

  it("沒有硬體不影響語音預約 —— 預約本來就是真的", () => {
    const a = scenarioAvailability(find("voice-booking"), { ...ready, hardware: false });
    expect(a.runnable).toBe(true);
    expect(a.degraded).toBeUndefined();
  });

  it("沒有硬體時語音開燈照演,但必須標示模擬設備", () => {
    const a = scenarioAvailability(find("voice-device"), { ...ready, hardware: false });
    expect(a.runnable).toBe(true);
    expect(a.degraded).toContain("模擬");
  });

  it("LINE 沒設定就擋下,不演假的推播", () => {
    const a = scenarioAvailability(find("line-push"), { ...ready, line: false });
    expect(a.runnable).toBe(false);
    expect(a.blockedReason).toContain("LINE");
  });

  it("掃碼試用不依賴硬體與 LINE", () => {
    const a = scenarioAvailability(find("mobile-handoff"), { resident: true, hardware: false, line: false });
    expect(a.runnable).toBe(true);
  });
});


describe("showcaseBlockReason", () => {
  it("連不上伺服器時說的是連線問題,不是叫人去建示範資料", () => {
    // 限流或斷線時 session 查詢也會失敗。若照著「尚未建立示範住戶」的訊息去跑
    // seed,只會浪費展示現場的時間 —— 真正的問題在連線。
    const reason = showcaseBlockReason({ sessionError: true, session: undefined });
    expect(reason).toContain("連線");
    expect(reason).not.toContain("示範資料建置");
  });

  it("順利拿到 session 但確實沒有示範住戶時,才說去建資料", () => {
    const reason = showcaseBlockReason({
      sessionError: false,
      session: { ready: false, blockedReason: "尚未建立示範住戶,請先執行 npm run seed:showcase" },
    });
    expect(reason).toContain("示範住戶");
  });

  it("一切就緒時沒有阻擋訊息", () => {
    expect(showcaseBlockReason({ sessionError: false, session: { ready: true } })).toBeNull();
  });

  it("查詢還沒回來時不下結論", () => {
    expect(showcaseBlockReason({ sessionError: false, session: undefined })).toBeNull();
  });
});

describe("seedShowcaseHousehold", () => {
  const SQL = ["0021_households.sql", "0022_legal_consents.sql"]
    .map((f) => fs.readFileSync(`migrations/sqlite/${f}`, "utf8"))
    .join("\n");
  const NOW = Date.UTC(2026, 10, 30);
  const TABLES = ["communities", "households", "household_members", "legal_documents", "consent_records", "users"];

  function freshDb() {
    const db = new Database(":memory:");
    db.prepare(
      `CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, openId TEXT UNIQUE, name TEXT, email TEXT,
        role TEXT, unitId INTEGER, tier TEXT, loginMethod TEXT)`,
    ).run();
    for (const stmt of SQL.split(";").map((s) => s.trim()).filter(Boolean)) db.prepare(stmt).run();
    db.prepare(`INSERT INTO users (openId, name, role) VALUES ('mgr', '王雅琳', 'resident')`).run();
    return db;
  }
  const count = (db: Database.Database, table: string) =>
    (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

  it("建立 JR-DEMO 家戶:管理者、成員、兒童各一,管理者看得到三位有效成員", () => {
    const db = freshDb();
    const r = seedShowcaseHousehold(db, { managerUserId: 1, unitId: 7, now: NOW });
    const repo = makeHouseholdRepo(db);
    expect(repo.activeMembership(1)?.memberRole).toBe("manager");
    expect(repo.members(r.householdId).filter((m) => m.status === "active")).toHaveLength(3);
    expect(db.prepare(`SELECT name FROM communities WHERE code = 'JR-DEMO'`).get()).toEqual({
      name: "精銳示範社區",
    });
    expect(repo.activeMembership(r.childUserId)?.memberRole).toBe("child");
  });

  it("重跑不會重複建立任何一列", () => {
    const db = freshDb();
    seedShowcaseHousehold(db, { managerUserId: 1, unitId: 7, now: NOW });
    const first = TABLES.map((t) => count(db, t));
    seedShowcaseHousehold(db, { managerUserId: 1, unitId: 7, now: NOW + 1000 });
    expect(TABLES.map((t) => count(db, t))).toEqual(first);
    expect(count(db, "legal_documents")).toBe(3);
    // 管理者與成員各同意兩份加入必備文件,兒童一份監護同意 —— 共 5 列(任務簡報寫 3,
    // 但 consentRequired 要求 privacy_notice 與 service_terms 兩份都有效)。
    expect(count(db, "consent_records")).toBe(5);
  });

  it("同意紀錄的通路與代理人正確,且管理者與成員不再被要求補同意", () => {
    const db = freshDb();
    const r = seedShowcaseHousehold(db, { managerUserId: 1, unitId: 7, now: NOW });
    const rows = db
      .prepare(`SELECT user_id AS u, doc_key AS d, action, acted_by AS a, channel FROM consent_records ORDER BY id`)
      .all() as Array<{ u: number; d: string; action: string; a: number; channel: string }>;
    expect(rows.every((x) => x.action === "accept" && x.channel === "admin")).toBe(true);
    expect(rows.find((x) => x.d === "child_guardian")).toMatchObject({ u: r.childUserId, a: 1 });
    const consent = makeConsentRepo(db);
    expect(consent.hasCurrent(1, JOIN_REQUIRED_DOCS, NOW)).toBe(true);
    expect(consent.hasCurrent(r.memberUserId, JOIN_REQUIRED_DOCS, NOW)).toBe(true);
  });

  it("已有正式文件時不以草案覆蓋,同意紀錄記在現行正式版本", () => {
    const db = freshDb();
    const consent = makeConsentRepo(db);
    for (const docKey of ["privacy_notice", "service_terms", "child_guardian"] as const) {
      consent.publish({ docKey, version: "v1", title: "正式", body: "正式內文", effectiveAt: NOW - 1000 });
    }
    const r = seedShowcaseHousehold(db, { managerUserId: 1, unitId: 7, now: NOW });
    expect(count(db, "legal_documents")).toBe(3);
    const versions = db.prepare(`SELECT DISTINCT version FROM consent_records`).all();
    expect(versions).toEqual([{ version: "v1" }]);
    expect(count(db, "consent_records")).toBe(5);
    expect(consent.hasCurrent(r.memberUserId, JOIN_REQUIRED_DOCS, NOW)).toBe(true);
  });

  it("production 且沒有任何文件時不發布草案、不寫同意紀錄,也不丟錯", () => {
    const saved = process.env.APP_PROFILE;
    process.env.APP_PROFILE = "production";
    try {
      const db = freshDb();
      const r = seedShowcaseHousehold(db, { managerUserId: 1, unitId: 7, now: NOW });
      expect(count(db, "legal_documents")).toBe(0);
      expect(count(db, "consent_records")).toBe(0);
      expect(makeHouseholdRepo(db).members(r.householdId).filter((m) => m.status === "active")).toHaveLength(3);
    } finally {
      if (saved === undefined) delete process.env.APP_PROFILE;
      else process.env.APP_PROFILE = saved;
    }
  });

  it("示範兒童與正式加入的兒童一樣開啟兒童模式", () => {
    const db = freshDb();
    const r = seedShowcaseHousehold(db, { managerUserId: 1, unitId: 7, now: NOW });
    seedShowcaseHousehold(db, { managerUserId: 1, unitId: 7, now: NOW + 1000 });
    const repo = makeHouseholdRepo(db);
    expect(repo.getPreferences(r.childUserId).kidMode).toBe(true);
    expect(repo.getPreferences(r.memberUserId).kidMode).toBe(false);
  });
});
