import { describe, expect, it } from 'vitest';
import {
  canGenerateInvite,
  canSubmitConsent,
  canSubmitJoin,
  consentBannerTitle,
} from '../src/lib/household-consent-form';

const consentReady = { privacyChecked: true, termsChecked: true, hasPrivacyDoc: true, hasTermsDoc: true, busy: false };
const joinReady = { ...consentReady, code: 'ABCD2345' };
const inviteReady = { memberRole: 'child' as const, guardianChecked: true, hasGuardianDoc: true, busy: false };

/** Flips each input to its blocking value in turn. */
function eachBlocked<T extends Record<string, unknown>>(ready: T, blocking: Partial<Record<keyof T, unknown>>): T[] {
  return (Object.keys(blocking) as (keyof T)[]).map((k) => ({ ...ready, [k]: blocking[k] }));
}

describe('canSubmitJoin', () => {
  it('is true only when everything is ready', () => {
    expect(canSubmitJoin(joinReady)).toBe(true);
    const blocked = eachBlocked(joinReady, {
      code: '', privacyChecked: false, termsChecked: false, hasPrivacyDoc: false, hasTermsDoc: false, busy: true,
    });
    expect(blocked).toHaveLength(6);
    for (const input of blocked) expect(canSubmitJoin(input)).toBe(false);
  });

  it('requires exactly 8 characters after trimming', () => {
    expect(canSubmitJoin({ ...joinReady, code: 'ABCD234' })).toBe(false);
    expect(canSubmitJoin({ ...joinReady, code: 'ABCD23456' })).toBe(false);
    expect(canSubmitJoin({ ...joinReady, code: '  ABCD2345 ' })).toBe(true);
    expect(canSubmitJoin({ ...joinReady, code: '        ' })).toBe(false);
  });
});

describe('canSubmitConsent', () => {
  it('is true only when both boxes are ticked, both documents loaded and not busy', () => {
    expect(canSubmitConsent(consentReady)).toBe(true);
    const blocked = eachBlocked(consentReady, {
      privacyChecked: false, termsChecked: false, hasPrivacyDoc: false, hasTermsDoc: false, busy: true,
    });
    expect(blocked).toHaveLength(5);
    for (const input of blocked) expect(canSubmitConsent(input)).toBe(false);
  });
});

describe('canGenerateInvite', () => {
  it('a child invite needs the guardian box and the guardian document', () => {
    expect(canGenerateInvite(inviteReady)).toBe(true);
    const blocked = eachBlocked(inviteReady, { guardianChecked: false, hasGuardianDoc: false, busy: true });
    expect(blocked).toHaveLength(3);
    for (const input of blocked) expect(canGenerateInvite(input)).toBe(false);
  });

  it('member and manager invites ignore the guardian box', () => {
    for (const memberRole of ['member', 'manager'] as const) {
      expect(canGenerateInvite({ memberRole, guardianChecked: false, hasGuardianDoc: false, busy: false })).toBe(true);
      expect(canGenerateInvite({ memberRole, guardianChecked: true, hasGuardianDoc: true, busy: true })).toBe(false);
    }
  });
});

describe('consentBannerTitle', () => {
  const st = (docKey: 'privacy_notice' | 'service_terms' | 'child_guardian', withdrawn: boolean) => ({
    docKey, currentVersion: 'v2', acceptedVersion: withdrawn ? null : 'v1', acceptedAt: null, upToDate: false, withdrawn,
  });

  it('says the user withdrew when any join-required document is withdrawn', () => {
    expect(consentBannerTitle([st('privacy_notice', false), st('service_terms', true)])).toBe('您已撤回同意，重新同意後才能使用家戶功能');
  });

  it('says the terms changed otherwise', () => {
    expect(consentBannerTitle([st('privacy_notice', false), st('service_terms', false), st('child_guardian', true)])).toBe('條款已更新，請重新閱讀並同意');
    expect(consentBannerTitle(undefined)).toBe('條款已更新，請重新閱讀並同意');
  });
});
