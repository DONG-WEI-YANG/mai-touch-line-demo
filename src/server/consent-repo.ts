import type Database from 'better-sqlite3';
import {
  DOC_KEYS,
  type ConsentAction,
  type ConsentChannel,
  type ConsentStatus,
  type DocKey,
} from '../shared/consent-types';

export const DRAFT_LEGAL_VERSION = 'draft-2026-11-30';

type LegalDoc = { version: string; title: string; body: string };

export function makeConsentRepo(db: Database.Database) {
  const latestRow = (userId: number, docKey: DocKey) =>
    db
      .prepare(
        `SELECT action, version, created_at AS createdAt FROM consent_records
         WHERE user_id = ? AND doc_key = ? ORDER BY id DESC LIMIT 1`,
      )
      .get(userId, docKey) as { action: ConsentAction; version: string; createdAt: number } | undefined;

  const current = (docKey: DocKey, now: number): LegalDoc | null =>
    (db
      .prepare(
        `SELECT version, title, body FROM legal_documents
         WHERE doc_key = ? AND effective_at <= ? ORDER BY effective_at DESC, rowid DESC LIMIT 1`,
      )
      .get(docKey, now) as LegalDoc | undefined) ?? null;

  const status = (userId: number, now: number): ConsentStatus[] =>
    DOC_KEYS.map((docKey) => {
      const currentVersion = current(docKey, now)?.version ?? null;
      const last = latestRow(userId, docKey);
      const withdrawn = last?.action === 'withdraw';
      const acceptedVersion = last?.action === 'accept' ? last.version : null;
      return {
        docKey,
        currentVersion,
        acceptedVersion,
        acceptedAt: last?.action === 'accept' ? last.createdAt : null,
        upToDate: currentVersion !== null && acceptedVersion === currentVersion,
        withdrawn,
      };
    });

  return {
    publish(input: {
      docKey: DocKey;
      version: string;
      title: string;
      body: string;
      effectiveAt: number;
    }): void {
      db.prepare(
        `INSERT INTO legal_documents (doc_key, version, title, body, effective_at) VALUES (?, ?, ?, ?, ?)`,
      ).run(input.docKey, input.version, input.title, input.body, input.effectiveAt);
    },

    current,

    /** True when any version of the document exists, effective or not. */
    hasAnyVersion(docKey: DocKey): boolean {
      return db.prepare(`SELECT 1 FROM legal_documents WHERE doc_key = ? LIMIT 1`).get(docKey) !== undefined;
    },

    record(input: {
      userId: number;
      docKey: DocKey;
      version: string;
      action: ConsentAction;
      actedBy: number;
      channel: ConsentChannel;
      now: number;
    }): void {
      db.prepare(
        `INSERT INTO consent_records (user_id, doc_key, version, action, acted_by, channel, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(input.userId, input.docKey, input.version, input.action, input.actedBy, input.channel, input.now);
    },

    status,

    hasCurrent(userId: number, docKeys: DocKey[], now: number): boolean {
      const all = status(userId, now);
      return docKeys.every((k) => all.find((s) => s.docKey === k)?.upToDate === true);
    },

    isWithdrawn(userId: number, docKey: DocKey): boolean {
      return latestRow(userId, docKey)?.action === 'withdraw';
    },
  };
}

export type ConsentRepo = ReturnType<typeof makeConsentRepo>;

const DRAFT_DOCS: Array<{ docKey: DocKey; title: string; body: string }> = [
  {
    docKey: 'privacy_notice',
    title: '個人資料告知事項（草案，待法務審閱）',
    body: [
      '**個人資料告知事項**',
      '',
      '[蒐集主體名稱]（以下稱本社區）為提供社區管家服務，向您告知下列事項：',
      '',
      '1. 蒐集目的：社區住戶管理、公共設施預約、訪客與車位管理、叫車與生活服務的聯繫安排、服務通知。',
      '2. 蒐集的資料：姓名、戶別、家戶成員關係、LINE 帳號識別碼、聯絡方式、預約與服務紀錄、您自行設定的習慣。',
      '3. 利用期間：自您同意起，至您退出家戶或撤回同意後 [保存期限] 止。法令另有規定者依其規定。',
      '4. 利用地區與對象：本社區、受本社區委託的物業與客服人員、受託的系統維運廠商。您使用叫車或生活服務時，必要的聯絡與服務資料會提供給承辦的廠商。資料存放於 [機房所在地]。',
      '5. 您的權利：您可向本社區請求查詢、閱覽、製給複本、補充或更正、停止蒐集處理利用、刪除您的個人資料。聯絡方式：[窗口]。',
      '6. 您可以選擇不提供。不提供時，將無法使用需要該資料的服務。',
    ].join('\n'),
  },
  {
    docKey: 'service_terms',
    title: '服務使用說明（草案，待法務審閱）',
    body: [
      '**服務使用說明**',
      '',
      '1. 管家的提醒與建議是輔助，預約、叫車與叫梯都要您確認後才成立。',
      '2. 訊息可能因網路或平台因素延遲。遇到緊急狀況，請直接聯絡管理中心或撥打緊急電話。',
      '3. 電梯預約是便利服務，不保證到達時間；電梯故障或緊急狀況時預約自動失效。',
      '4. 叫車與生活服務由車行及廠商提供，車資、服務內容與相關責任依您與廠商之間的約定處理。',
      '5. 請妥善保管您的帳號，並在成員異動時通知家戶管理者。',
      '6. 本說明不排除依法不得排除的責任。',
    ].join('\n'),
  },
  {
    docKey: 'child_guardian',
    title: '兒童使用同意（草案，待法務審閱）',
    body: '我是這位兒童的法定代理人，同意本社區依個資告知事項蒐集與利用其資料，並同意其使用兒童模式。兒童模式只能查詢，不能預約或叫車。',
  },
];

/**
 * Publishes the draft legal copy (client spec 6.1-6.3) for each document that has no version at all,
 * so a seed run never replaces a published document. Publishes nothing under APP_PROFILE=production.
 * Safe to call repeatedly.
 */
export function seedDraftLegalDocuments(repo: ConsentRepo, now: number): void {
  if (process.env.APP_PROFILE === 'production') return;
  for (const d of DRAFT_DOCS) {
    if (repo.hasAnyVersion(d.docKey)) continue;
    repo.publish({ ...d, version: DRAFT_LEGAL_VERSION, effectiveAt: now });
  }
}
