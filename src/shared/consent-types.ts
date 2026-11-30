export type DocKey = 'privacy_notice' | 'service_terms' | 'child_guardian';

export const DOC_KEYS: DocKey[] = ['privacy_notice', 'service_terms', 'child_guardian'];

/** Documents every member must have accepted (current version) to use household features. */
export const JOIN_REQUIRED_DOCS: DocKey[] = ['privacy_notice', 'service_terms'];

export type ConsentAction = 'accept' | 'withdraw';
export type ConsentChannel = 'web' | 'line' | 'admin';

export type ConsentStatus = {
  docKey: DocKey;
  currentVersion: string | null;
  acceptedVersion: string | null;
  /** ms timestamp of the latest accept row, null when none or the latest row is a withdraw. */
  acceptedAt: number | null;
  upToDate: boolean;
  withdrawn: boolean;
};
