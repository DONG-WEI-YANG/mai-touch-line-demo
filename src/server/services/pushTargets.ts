import type Database from 'better-sqlite3';
import { makeHouseholdRepo } from '../household-repo';
import { makeConsentRepo } from '../consent-repo';
import { isInQuietHours } from '../../shared/household-privacy';

export type PushTargetInput = {
  scope: 'personal' | 'household';
  userId: number;
  channelId: string;
  nowMs: number;
  urgent?: boolean;
};

export type PushTargets = { lineUserIds: string[]; deferred: number[] };

/**
 * Decide which LINE users a push reaches. Withdrawn privacy consent excludes a user
 * even when urgent. Quiet hours defer (not drop) unless urgent. Users without a LINE
 * binding on this channel are skipped silently.
 */
export function resolvePushTargets(db: Database.Database, input: PushTargetInput): PushTargets {
  const households = makeHouseholdRepo(db);
  const consent = makeConsentRepo(db);

  let userIds: number[];
  if (input.scope === 'personal') {
    userIds = [input.userId];
  } else {
    const membership = households.activeMembership(input.userId);
    if (!membership) return { lineUserIds: [], deferred: [] };
    userIds = households
      .members(membership.householdId)
      .filter((m) => m.status === 'active' && households.getPreferences(m.userId).receiveHouseholdPush)
      .map((m) => m.userId);
  }

  const findLine = db.prepare(`SELECT line_user_id AS id FROM line_user WHERE channel_id = ? AND app_user_id = ?`);
  const lineUserIds = new Set<string>();
  const deferred = new Set<number>();
  for (const userId of userIds) {
    if (consent.isWithdrawn(userId, 'privacy_notice')) continue;
    const rows = findLine.all(input.channelId, userId) as { id: string }[];
    if (rows.length === 0) continue;
    if (!input.urgent && isInQuietHours(households.getPreferences(userId), input.nowMs)) {
      deferred.add(userId);
      continue;
    }
    for (const r of rows) lineUserIds.add(r.id);
  }
  return { lineUserIds: [...lineUserIds].sort(), deferred: [...deferred].sort((a, b) => a - b) };
}
