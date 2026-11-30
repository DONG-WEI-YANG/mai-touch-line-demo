import type { MemberPreferences, MemberRole } from './household-types';

export const DEFAULT_PREFERENCES: MemberPreferences = {
  shareRecordsWithHousehold: false,
  receiveHouseholdPush: true,
  quietStart: null,
  quietEnd: null,
  kidMode: false,
};

/**
 * A record is visible to its owner, or to another member of the same household
 * only when the owner has opted in. No role (managers included) bypasses consent.
 */
export function canViewMemberRecord(
  viewer: { userId: number; householdId: number | null; memberRole: MemberRole | null },
  owner: { userId: number; householdId: number | null; prefs: MemberPreferences },
): boolean {
  if (viewer.userId === owner.userId) return true;
  if (viewer.householdId === null || owner.householdId === null) return false;
  return viewer.householdId === owner.householdId && owner.prefs.shareRecordsWithHousehold;
}

function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

const TAIPEI_OFFSET_MS = 8 * 3600000;

/** Quiet window is [start, end) in Asia/Taipei (no DST); start > end crosses midnight. */
export function isInQuietHours(prefs: MemberPreferences, nowMs: number): boolean {
  if (prefs.quietStart === null || prefs.quietEnd === null) return false;
  const now = Math.floor(((nowMs + TAIPEI_OFFSET_MS) % 86400000) / 60000);
  const start = toMinutes(prefs.quietStart);
  const end = toMinutes(prefs.quietEnd);
  if (start === end) return false;
  return start < end ? now >= start && now < end : now >= start || now < end;
}
