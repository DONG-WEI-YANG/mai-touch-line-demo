/**
 * 家戶頁的同意表單規則。送出的版本是頁面自動帶入的，所以「使用者確實勾選」
 * 只靠這裡的判斷把關；改這裡要同步改 tests/household-consent-form.test.ts。
 */
import { JOIN_REQUIRED_DOCS, type ConsentStatus } from "../shared/consent-types";

export type ConsentFormInput = {
  privacyChecked: boolean;
  termsChecked: boolean;
  hasPrivacyDoc: boolean;
  hasTermsDoc: boolean;
  busy: boolean;
};

export const INVITE_CODE_LENGTH = 8;

/** 兩份文件都已載入、兩個勾選框都勾了、且沒有進行中的操作。 */
export function canSubmitConsent(input: ConsentFormInput): boolean {
  return input.privacyChecked && input.termsChecked && input.hasPrivacyDoc && input.hasTermsDoc && !input.busy;
}

/** 同意條件之外，去除前後空白的邀請碼須剛好 8 碼。 */
export function canSubmitJoin(input: ConsentFormInput & { code: string }): boolean {
  return input.code.trim().length === INVITE_CODE_LENGTH && canSubmitConsent(input);
}

/** 邀請兒童時須勾選法定代理人同意，且同意書已載入；其他身分不看這兩項。 */
export function canGenerateInvite(input: {
  memberRole: "manager" | "member" | "child";
  guardianChecked: boolean;
  hasGuardianDoc: boolean;
  busy: boolean;
}): boolean {
  if (input.busy) return false;
  if (input.memberRole === "child") return input.guardianChecked && input.hasGuardianDoc;
  return true;
}

/** 需要補同意時的橫幅標題：撤回與改版說法不同。 */
export function consentBannerTitle(statuses: ConsentStatus[] | undefined): string {
  const withdrawn = (statuses ?? []).some((s) => JOIN_REQUIRED_DOCS.includes(s.docKey) && s.withdrawn);
  return withdrawn ? "您已撤回同意，重新同意後才能使用家戶功能" : "條款已更新，請重新閱讀並同意";
}
