/**
 * 我的家戶 — 加入／管理家戶、同意條款、隱私偏好
 */
import React, { useEffect, useRef, useState } from "react";
import { View, Text, TouchableOpacity, ScrollView, Switch, TextInput, StyleSheet, ActivityIndicator } from "react-native";
import { useRouter } from "expo-router";
import { ScreenContainer } from "@/components/screen-container";
import { IconSymbol } from "@/components/ui/icon-symbol";
import { useColors } from "@/hooks/use-colors";
import { trpc } from "@/lib/trpc";
import { parseError } from "@/lib/error-utils";
import { Alert } from "@/lib/alert";
import { canGenerateInvite, canSubmitConsent, canSubmitJoin, consentBannerTitle } from "@/lib/household-consent-form";

type DocKey = "privacy_notice" | "service_terms" | "child_guardian";
type Role = "manager" | "member" | "child";
type LegalDoc = { docKey: DocKey; version: string; title: string; body: string };

const ROLE_LABEL: Record<Role, string> = { manager: "管理者", member: "成員", child: "兒童" };
const QUIET_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** 內文為純文字，空行分段，第一行為 **粗體** 標題。 */
function cleanBody(body: string): string {
  return body.replace(/\*\*/g, "");
}

function formatTime(value: string | number): string {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleString("zh-TW", { timeZone: "Asia/Taipei", hour12: false });
}

function formatDay(value: string): string {
  const d = new Date(value.includes("T") || value.includes("Z") ? value : value.replace(" ", "T") + "Z");
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleDateString("zh-TW", { timeZone: "Asia/Taipei" });
}

/** Taipei calendar date, YYYY-MM-DD. */
function formatIsoDay(ms: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
}

function LegalText({ doc }: { doc: LegalDoc }) {
  const colors = useColors();
  return (
    <View style={[s.docBox, { borderColor: colors.border, backgroundColor: colors.background }]}>
      <Text style={[s.docTitle, { color: colors.foreground }]}>{doc.title}</Text>
      <Text style={[s.small, { color: colors.muted }]}>版本 {doc.version}</Text>
      <ScrollView style={s.docScroll} nestedScrollEnabled>
        {cleanBody(doc.body).split(/\n\s*\n/).map((para, i) => (
          <Text key={i} style={[s.docPara, { color: colors.foreground }]}>{para.trim()}</Text>
        ))}
      </ScrollView>
    </View>
  );
}

function CheckRow({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  const colors = useColors();
  return (
    <TouchableOpacity
      accessibilityRole="checkbox"
      accessibilityState={{ checked, disabled: !!disabled }}
      accessibilityLabel={label}
      disabled={disabled}
      onPress={() => onChange(!checked)}
      style={s.checkRow}
      activeOpacity={0.7}
    >
      <View style={[s.checkBox, { borderColor: checked ? colors.primary : colors.muted, backgroundColor: checked ? colors.primary : "transparent" }]}>
        {checked && <Text style={{ color: "#fff", fontSize: 14, fontWeight: "700" }}>✓</Text>}
      </View>
      <Text style={[s.checkLabel, { color: colors.foreground }]}>{label}</Text>
    </TouchableOpacity>
  );
}

function Btn({ label, onPress, disabled, tone = "primary", busy }: { label: string; onPress: () => void; disabled?: boolean; tone?: "primary" | "danger" | "plain"; busy?: boolean }) {
  const colors = useColors();
  const off = disabled || busy;
  const bg = tone === "primary" ? colors.primary : "transparent";
  const fg = tone === "primary" ? "#fff" : tone === "danger" ? colors.error : colors.foreground;
  const border = tone === "danger" ? colors.error : tone === "plain" ? colors.border : colors.primary;
  return (
    <TouchableOpacity
      accessibilityRole="button"
      accessibilityState={{ disabled: !!off }}
      disabled={off}
      onPress={onPress}
      activeOpacity={0.7}
      style={[s.btn, { backgroundColor: bg, borderColor: border, opacity: off ? 0.45 : 1 }]}
    >
      <Text style={[s.btnText, { color: fg }]}>{busy ? "處理中…" : label}</Text>
    </TouchableOpacity>
  );
}

export default function HouseholdScreen() {
  const colors = useColors();
  const router = useRouter();
  const utils = trpc.useUtils();

  const mine = trpc.households.mine.useQuery();
  const docsQ = trpc.households.legalDocuments.useQuery();
  const consentQ = trpc.households.consentStatus.useQuery();
  const me = trpc.auth.me.useQuery();
  const selfUserId = me.data?.id ?? null;
  const household = mine.data?.household ?? null;
  const prefsQ = trpc.households.preferences.useQuery(undefined, { enabled: !!household });

  const redeem = trpc.households.redeemInvite.useMutation();
  const accept = trpc.households.acceptConsent.useMutation();
  const withdraw = trpc.households.withdrawConsent.useMutation();
  const createInvite = trpc.households.createInvite.useMutation();
  const revoke = trpc.households.revokeMember.useMutation();
  const updatePrefs = trpc.households.updatePreferences.useMutation();

  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);
  const [code, setCode] = useState("");
  const [agreePrivacy, setAgreePrivacy] = useState(false);
  const [agreeTerms, setAgreeTerms] = useState(false);
  const [openDoc, setOpenDoc] = useState<DocKey | null>(null);
  const [inviteRole, setInviteRole] = useState<Role>("member");
  const [guardianOk, setGuardianOk] = useState(false);
  const [invite, setInvite] = useState<{ code: string; expiresAt: number } | null>(null);
  const [confirm, setConfirm] = useState<{ kind: "leave" } | { kind: "remove"; userId: number; name: string } | { kind: "withdraw" } | null>(null);
  const [quietStart, setQuietStart] = useState("");
  const [quietEnd, setQuietEnd] = useState("");
  const busy = useRef(false);

  const docs = docsQ.data ?? [];
  const docOf = (k: DocKey) => docs.find((d) => d.docKey === k);
  const privacy = docOf("privacy_notice");
  const terms = docOf("service_terms");
  const guardianDoc = docOf("child_guardian");
  const myRole = mine.data?.myRole ?? null;
  const isManager = myRole === "manager";
  const isChild = myRole === "child";
  const consentRequired = !!mine.data?.consentRequired;
  const prefs = prefsQ.data;

  useEffect(() => {
    if (prefs) {
      setQuietStart(prefs.quietStart ?? "");
      setQuietEnd(prefs.quietEnd ?? "");
    }
  }, [prefs?.quietStart, prefs?.quietEnd]);

  const run = async (task: () => Promise<unknown>, okText?: string) => {
    if (busy.current) return false;
    busy.current = true;
    setNotice(null);
    try {
      await task();
      if (okText) setNotice({ text: okText });
      return true;
    } catch (e) {
      setNotice({ text: `未完成：${parseError(e)}`, error: true });
      return false;
    } finally {
      // Refetch on success and failure so the page always reflects server state.
      await utils.households.invalidate().catch(() => undefined);
      busy.current = false;
    }
  };

  const pending = redeem.isPending || accept.isPending || withdraw.isPending || createInvite.isPending || revoke.isPending || updatePrefs.isPending;
  const consentInput = { privacyChecked: agreePrivacy, termsChecked: agreeTerms, hasPrivacyDoc: !!privacy, hasTermsDoc: !!terms, busy: pending };

  const join = async () => {
    // The versions below are filled in automatically, so the ticked boxes are re-checked here too.
    if (!privacy || !terms || !canSubmitJoin({ ...consentInput, code })) return;
    const ok = await run(
      () => redeem.mutateAsync({ code: code.trim().toUpperCase(), accepted: { privacy_notice: privacy.version, service_terms: terms.version } }),
      "已加入家戶",
    );
    if (ok) { setCode(""); setAgreePrivacy(false); setAgreeTerms(false); }
  };

  const reaccept = async () => {
    if (!privacy || !terms || !canSubmitConsent(consentInput)) return;
    const ok = await run(
      () => accept.mutateAsync({ accepted: [{ docKey: "privacy_notice", version: privacy.version }, { docKey: "service_terms", version: terms.version }] }),
      "已同意最新條款",
    );
    if (ok) { setAgreePrivacy(false); setAgreeTerms(false); }
  };

  const makeInvite = async () => {
    setInvite(null);
    const isChild = inviteRole === "child";
    let result: { code: string; expiresAt: number } | undefined;
    const ok = await run(async () => {
      result = await createInvite.mutateAsync({ memberRole: inviteRole, guardianConfirmed: isChild ? guardianOk : undefined });
    });
    if (ok && result) { setInvite(result); setGuardianOk(false); }
  };

  const savePrefs = (patch: Parameters<typeof updatePrefs.mutateAsync>[0], okText?: string) =>
    run(() => updatePrefs.mutateAsync(patch), okText);

  const saveQuiet = async () => {
    const a = quietStart.trim();
    const b = quietEnd.trim();
    if ((a && !QUIET_RE.test(a)) || (b && !QUIET_RE.test(b))) {
      Alert.alert("時間格式不正確", "請輸入 24 小時制 HH:MM，例如 22:00。");
      return;
    }
    if (!!a !== !!b) {
      Alert.alert("請填寫完整", "安靜時段需同時填寫開始與結束時間，或兩者都留空。");
      return;
    }
    await savePrefs({ quietStart: a || null, quietEnd: b || null }, "安靜時段已儲存");
  };

  const status = (k: DocKey) => consentQ.data?.find((c) => c.docKey === k);

  const loadingAny = mine.isLoading || docsQ.isLoading;
  const loadError = mine.error ?? docsQ.error;

  const retry = () => { void mine.refetch(); void docsQ.refetch(); void consentQ.refetch(); void prefsQ.refetch(); };

  const readDocs = (
    <View>
      {privacy && openDoc === "privacy_notice" && <LegalText doc={privacy} />}
      {terms && openDoc === "service_terms" && <LegalText doc={terms} />}
      {guardianDoc && openDoc === "child_guardian" && <LegalText doc={guardianDoc} />}
    </View>
  );

  const doConfirmAction = async () => {
    const c = confirm;
    if (!c) return;
    setConfirm(null);
    if (c.kind === "withdraw") {
      await run(() => withdraw.mutateAsync({ docKeys: ["privacy_notice", "service_terms"] }), "已撤回同意，相關推播將停止");
    }
    if (c.kind === "remove") await run(() => revoke.mutateAsync({ targetUserId: c.userId }), `已移除 ${c.name}`);
    if (c.kind === "leave") {
      const self = selfUserId;
      if (self == null) { setNotice({ text: "未完成：無法辨識目前成員，請重新整理後重試。", error: true }); return; }
      await run(() => revoke.mutateAsync({ targetUserId: self }), "已退出家戶");
    }
  };

  const confirmBox = (text: string, label: string) => (
    <View style={[s.confirmBox, { borderColor: colors.error }]}>
      <Text accessibilityRole="alert" style={{ color: colors.foreground, lineHeight: 21 }}>{text}</Text>
      <Btn label={label} tone="danger" onPress={doConfirmAction} disabled={pending} />
      <Btn label="取消" tone="plain" onPress={() => setConfirm(null)} disabled={pending} />
    </View>
  );

  const consentForm = (cta: string, onSubmit: () => void, canSubmit: boolean) => (
    <View>
      {!privacy || !terms ? (
        <Text style={{ color: colors.error }}>條款尚未正式發布，暫時無法加入或同意。</Text>
      ) : (
        <>
          <LegalText doc={privacy} />
          <CheckRow checked={agreePrivacy} onChange={setAgreePrivacy} label={`我已閱讀並同意《${privacy.title}》`} />
          <LegalText doc={terms} />
          <CheckRow checked={agreeTerms} onChange={setAgreeTerms} label={`我已閱讀並同意《${terms.title}》`} />
          <Btn label={cta} onPress={onSubmit} busy={pending} disabled={!canSubmit} />
        </>
      )}
    </View>
  );

  return (
    <ScreenContainer edges={["top"]}>
      <View style={s.header}>
        <TouchableOpacity accessibilityRole="button" accessibilityLabel="返回" style={[s.back, { backgroundColor: colors.surface }]} onPress={() => router.back()} activeOpacity={0.7}>
          <IconSymbol name="chevron.left" size={20} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[s.title, { color: colors.foreground }]}>我的家戶</Text>
      </View>

      <ScrollView contentContainerStyle={s.content} showsVerticalScrollIndicator={false}>
        {!!notice && (
          <Text accessibilityRole="alert" style={{ color: notice.error ? colors.error : colors.success, marginBottom: 12 }}>{notice.text}</Text>
        )}

        {loadingAny && <ActivityIndicator color={colors.primary} style={{ marginVertical: 40 }} />}

        {!loadingAny && loadError && (
          <View style={s.card}>
            <Text accessibilityRole="alert" style={{ color: colors.error }}>無法取得家戶資料：{parseError(loadError)}</Text>
            <Btn label="重新載入" tone="plain" onPress={retry} />
          </View>
        )}

        {!loadingAny && !loadError && !household && (
          <View style={[s.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
            <Text style={[s.h2, { color: colors.foreground }]}>加入家戶</Text>
            <Text style={[s.small, { color: colors.muted, marginBottom: 12 }]}>您目前沒有加入任何家戶。請向家戶管理者索取 8 碼邀請碼。</Text>
            <Text style={[s.label, { color: colors.foreground }]}>輸入邀請碼</Text>
            <TextInput
              accessibilityLabel="輸入邀請碼"
              value={code}
              onChangeText={(t) => setCode(t.toUpperCase())}
              autoCapitalize="characters"
              autoCorrect={false}
              maxLength={8}
              placeholder="8 碼邀請碼"
              placeholderTextColor={colors.muted}
              style={[s.input, { color: colors.foreground, borderColor: colors.border, backgroundColor: colors.background }]}
            />
            {consentForm("加入家戶", join, canSubmitJoin({ ...consentInput, code }))}
          </View>
        )}

        {!loadingAny && !loadError && household && (
          <>
            <View style={[s.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
              <Text style={[s.h2, { color: colors.foreground }]}>{household.name}</Text>
              <Text style={[s.small, { color: colors.muted }]}>您的身分：{myRole ? ROLE_LABEL[myRole as Role] : ""}</Text>
            </View>

            {consentRequired && (
              <View style={[s.card, { borderColor: colors.warning, backgroundColor: colors.surface }]}>
                <Text accessibilityRole="alert" style={[s.h2, { color: colors.warning }]}>{consentBannerTitle(consentQ.data)}</Text>
                <Text style={[s.small, { color: colors.muted, marginBottom: 12 }]}>同意前，邀請、移除成員與偏好設定暫時無法使用；仍可關閉分享紀錄與家戶推播。</Text>
                {consentForm("同意並繼續", reaccept, canSubmitConsent(consentInput))}
              </View>
            )}

            <View style={[s.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
              <Text style={[s.h2, { color: colors.foreground }]}>家戶成員</Text>
              {mine.data!.members.length === 0 && <Text style={{ color: colors.muted }}>目前沒有成員資料。</Text>}
              {mine.data!.members.map((m) => (
                <View key={m.id} style={[s.memberRow, { borderColor: colors.border }]}>
                  <View style={{ flex: 1 }}>
                    <Text style={[s.memberName, { color: colors.foreground }]}>{m.userName ?? `成員 #${m.userId}`}{m.userId === selfUserId ? "（我）" : ""}</Text>
                    <Text style={[s.small, { color: colors.muted }]}>{ROLE_LABEL[m.memberRole as Role]}　加入於 {formatDay(m.joinedAt)}</Text>
                  </View>
                  {isManager && m.userId !== selfUserId && (
                    <Btn label="移除" tone="danger" disabled={pending || consentRequired} onPress={() => setConfirm({ kind: "remove", userId: m.userId, name: m.userName ?? `成員 #${m.userId}` })} />
                  )}
                </View>
              ))}
              {confirm?.kind === "remove" && confirmBox(`確定移除 ${confirm.name}？對方將無法再使用此家戶的功能，歷史紀錄會保留。`, "確認移除")}
            </View>

            {isManager && (
              <View style={[s.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
                <Text style={[s.h2, { color: colors.foreground }]}>產生邀請碼</Text>
                <View style={s.roleRow}>
                  {(["member", "child", "manager"] as Role[]).map((r) => (
                    <TouchableOpacity
                      key={r}
                      accessibilityRole="radio"
                      accessibilityState={{ selected: inviteRole === r }}
                      onPress={() => { setInviteRole(r); setGuardianOk(false); setInvite(null); }}
                      style={[s.roleChip, { borderColor: inviteRole === r ? colors.primary : colors.border, backgroundColor: inviteRole === r ? colors.primary + "20" : "transparent" }]}
                    >
                      <Text style={{ color: colors.foreground, fontWeight: inviteRole === r ? "700" : "400" }}>{ROLE_LABEL[r]}</Text>
                    </TouchableOpacity>
                  ))}
                </View>
                {inviteRole === "child" && (
                  <View>
                    {guardianDoc ? <LegalText doc={guardianDoc} /> : <Text style={{ color: colors.error }}>兒童使用同意書尚未發布，暫時無法邀請兒童。</Text>}
                    <CheckRow checked={guardianOk} onChange={setGuardianOk} label="我是此兒童的法定代理人，已閱讀並同意上述兒童使用同意" disabled={!guardianDoc} />
                  </View>
                )}
                <Btn label="產生邀請碼" onPress={makeInvite} busy={createInvite.isPending} disabled={consentRequired || !canGenerateInvite({ memberRole: inviteRole, guardianChecked: guardianOk, hasGuardianDoc: !!guardianDoc, busy: pending })} />
                {invite && (
                  <View style={[s.inviteBox, { borderColor: colors.primary }]}>
                    <Text selectable accessibilityLabel={`邀請碼 ${invite.code}`} style={[s.inviteCode, { color: colors.primary }]}>{invite.code}</Text>
                    <Text style={[s.small, { color: colors.muted }]}>有效至 {formatTime(invite.expiresAt)}，僅能使用一次</Text>
                  </View>
                )}
              </View>
            )}

            <View style={[s.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
              <Text style={[s.h2, { color: colors.foreground }]}>隱私與推播</Text>
              {prefsQ.isLoading && <ActivityIndicator color={colors.primary} />}
              {prefsQ.error && (
                <View>
                  <Text accessibilityRole="alert" style={{ color: colors.error }}>無法取得偏好設定：{parseError(prefsQ.error)}</Text>
                  <Btn label="重新載入" tone="plain" onPress={() => void prefsQ.refetch()} />
                </View>
              )}
              {prefs && (
                <>
                  <View style={s.switchRow}>
                    <View style={{ flex: 1 }}>
                      <Text style={[s.memberName, { color: colors.foreground }]}>與家戶分享我的紀錄</Text>
                      <Text style={[s.small, { color: colors.muted }]}>預設關閉；退出或被移除時會自動關閉。</Text>
                    </View>
                    <Switch accessibilityLabel="與家戶分享我的紀錄" value={prefs.shareRecordsWithHousehold} disabled={pending || (consentRequired && !prefs.shareRecordsWithHousehold)} onValueChange={(v) => void savePrefs({ shareRecordsWithHousehold: v })} trackColor={{ false: colors.border, true: colors.primary }} thumbColor="#fff" />
                  </View>
                  <View style={s.switchRow}>
                    <View style={{ flex: 1 }}>
                      <Text style={[s.memberName, { color: colors.foreground }]}>接收家戶推播</Text>
                    </View>
                    <Switch accessibilityLabel="接收家戶推播" value={prefs.receiveHouseholdPush} disabled={pending || (consentRequired && !prefs.receiveHouseholdPush)} onValueChange={(v) => void savePrefs({ receiveHouseholdPush: v })} trackColor={{ false: colors.border, true: colors.primary }} thumbColor="#fff" />
                  </View>
                  <Text style={[s.label, { color: colors.foreground }]}>安靜時段（台北時間，HH:MM，兩格留空表示不設定）</Text>
                  <View style={s.quietRow}>
                    <TextInput accessibilityLabel="安靜時段開始" editable={!consentRequired} value={quietStart} onChangeText={setQuietStart} placeholder="22:00" placeholderTextColor={colors.muted} maxLength={5} style={[s.input, s.quietInput, { color: colors.foreground, borderColor: colors.border, backgroundColor: colors.background }]} />
                    <Text style={{ color: colors.muted }}>至</Text>
                    <TextInput accessibilityLabel="安靜時段結束" editable={!consentRequired} value={quietEnd} onChangeText={setQuietEnd} placeholder="07:00" placeholderTextColor={colors.muted} maxLength={5} style={[s.input, s.quietInput, { color: colors.foreground, borderColor: colors.border, backgroundColor: colors.background }]} />
                  </View>
                  <Btn label="儲存安靜時段" tone="plain" onPress={saveQuiet} disabled={pending || consentRequired} />
                </>
              )}
            </View>

            <View style={[s.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
              <Text style={[s.h2, { color: colors.foreground }]}>個資與同意</Text>
              {consentQ.error && (
                <View>
                  <Text accessibilityRole="alert" style={{ color: colors.error }}>無法取得同意狀態：{parseError(consentQ.error)}</Text>
                  <Btn label="重新載入" tone="plain" onPress={() => void consentQ.refetch()} />
                </View>
              )}
              {isChild && (() => {
                const st = status("child_guardian");
                return (
                  <View style={[s.memberRow, { borderColor: colors.border, flexDirection: "column", alignItems: "stretch" }]}>
                    <Text style={[s.memberName, { color: colors.foreground }]}>{guardianDoc?.title ?? "兒童使用同意"}</Text>
                    <Text style={[s.small, { color: colors.muted }]}>
                      {st?.acceptedVersion ? `版本 ${st.acceptedVersion}${st.acceptedAt != null ? `（${formatIsoDay(st.acceptedAt)}）` : ""}` : "尚無同意紀錄"}
                    </Text>
                    <Text style={[s.small, { color: colors.muted }]}>由法定代理人同意</Text>
                    {guardianDoc && (
                      <TouchableOpacity accessibilityRole="link" onPress={() => setOpenDoc(openDoc === "child_guardian" ? null : "child_guardian")}>
                        <Text style={{ color: colors.primary, marginTop: 4 }}>{openDoc === "child_guardian" ? "收合全文" : "閱讀全文"}</Text>
                      </TouchableOpacity>
                    )}
                  </View>
                );
              })()}
              {!isChild && (["privacy_notice", "service_terms"] as DocKey[]).map((k) => {
                const doc = docOf(k);
                const st = status(k);
                return (
                  <View key={k} style={[s.memberRow, { borderColor: colors.border, flexDirection: "column", alignItems: "stretch" }]}>
                    <Text style={[s.memberName, { color: colors.foreground }]}>{doc?.title ?? (k === "privacy_notice" ? "個人資料告知事項" : "服務使用說明")}</Text>
                    <Text style={[s.small, { color: colors.muted }]}>
                      {st?.withdrawn ? "已撤回同意" : st?.acceptedVersion ? `已同意版本 ${st.acceptedVersion}${st.acceptedAt != null ? `（${formatIsoDay(st.acceptedAt)}）` : ""}${st.upToDate ? "" : "（有新版本）"}` : "尚未同意"}
                    </Text>
                    {doc && (
                      <TouchableOpacity accessibilityRole="link" onPress={() => setOpenDoc(openDoc === k ? null : k)}>
                        <Text style={{ color: colors.primary, marginTop: 4 }}>{openDoc === k ? "收合全文" : "閱讀全文"}</Text>
                      </TouchableOpacity>
                    )}
                  </View>
                );
              })}
              {readDocs}
              {!isChild && <Btn label="撤回同意" tone="danger" disabled={pending} onPress={() => setConfirm({ kind: "withdraw" })} />}
              {!isChild && confirm?.kind === "withdraw" && confirmBox("撤回後，家戶相關的推播與功能將停止，需重新同意才能再使用。確定撤回？", "確認撤回同意")}
            </View>

            <View style={[s.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
              <Btn label="退出家戶" tone="danger" disabled={pending} onPress={() => setConfirm({ kind: "leave" })} />
              {confirm?.kind === "leave" && confirmBox("確定退出此家戶？退出後家戶內不再看到您，歷史紀錄會保留。", "確認退出")}
            </View>
          </>
        )}
      </ScrollView>
    </ScreenContainer>
  );
}

const s = StyleSheet.create({
  header: { flexDirection: "row", alignItems: "center", paddingHorizontal: 16, paddingVertical: 12, gap: 12 },
  back: { width: 36, height: 36, borderRadius: 18, alignItems: "center", justifyContent: "center" },
  title: { fontSize: 22, fontWeight: "700" },
  content: { padding: 16, paddingBottom: 40 },
  card: { padding: 16, borderRadius: 16, borderWidth: 0.5, marginBottom: 16, gap: 10 },
  h2: { fontSize: 17, fontWeight: "700" },
  small: { fontSize: 13, lineHeight: 18 },
  label: { fontSize: 14, fontWeight: "600" },
  input: { borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, fontSize: 16 },
  quietRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  quietInput: { flex: 1 },
  docBox: { borderWidth: 1, borderRadius: 10, padding: 12, gap: 4 },
  docTitle: { fontSize: 15, fontWeight: "700" },
  docScroll: { maxHeight: 220, marginTop: 6 },
  docPara: { fontSize: 14, lineHeight: 21, marginBottom: 10 },
  checkRow: { flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 8 },
  checkBox: { width: 22, height: 22, borderRadius: 5, borderWidth: 2, alignItems: "center", justifyContent: "center" },
  checkLabel: { flex: 1, fontSize: 14, lineHeight: 20 },
  btn: { paddingVertical: 11, paddingHorizontal: 16, borderRadius: 12, borderWidth: 1, alignItems: "center" },
  btnText: { fontSize: 15, fontWeight: "600" },
  memberRow: { flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 10, borderTopWidth: 0.5 },
  memberName: { fontSize: 15, fontWeight: "600" },
  roleRow: { flexDirection: "row", gap: 8 },
  roleChip: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 18, borderWidth: 1 },
  inviteBox: { borderWidth: 1.5, borderRadius: 12, padding: 14, alignItems: "center", gap: 4 },
  inviteCode: { fontSize: 28, fontWeight: "800", letterSpacing: 4 },
  switchRow: { flexDirection: "row", alignItems: "center", gap: 12 },
  confirmBox: { borderWidth: 1, borderRadius: 12, padding: 12, gap: 10, marginTop: 8 },
});
