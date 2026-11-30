export type MemberRole = 'manager' | 'member' | 'child';

export type MemberPreferences = {
  shareRecordsWithHousehold: boolean;
  receiveHouseholdPush: boolean;
  /** 'HH:MM' in Asia/Taipei, or null when quiet hours are not set. */
  quietStart: string | null;
  quietEnd: string | null;
  kidMode: boolean;
};
