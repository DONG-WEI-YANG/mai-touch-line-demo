# 系統完整性驗證基準

更新日期：2026-09-08。本文件取代 2026-02-15 的主觀完成比例；測試通過不代表正式服務或實體硬體已驗收。

## 本輪已驗證

| 項目 | 結果 |
|---|---|
| Vitest | 99 個測試檔、678 項測試通過 |
| 覆蓋率門檻 | 通過；statements 53.89%、branches 47.83%、functions 52.08%、lines 54.81% |
| TypeScript | `npm run type-check` 通過 |
| ESLint | `npm run lint` 通過 |
| Web 靜態輸出 | `npm run web:build` 通過 |
| 隔離系統 smoke | 認證、診斷權限、預約、AI 成功／失敗契約及靜態輸出全部通過 |

## 本輪交付

後續預約修正：一般 API 拒絕停用設施，API 與語音寫入共用按設施／日期的容量檢查及鎖。新增 5 項回歸測試後共 97 檔、649 項通過；覆蓋率 statements 52.68%、branches 46.90%、functions 50.83%、lines 53.54%，型別、lint 與隔離 smoke 通過。鎖僅保障單一後端程序，多實例仍需資料庫層併發保護。

- PR 與手動驗證工作流程：`.github/workflows/verify.yml`。
- GitHub Pages 部署前加入型別、lint、覆蓋率與隔離 smoke 檢查，任一步失敗即停止後續部署。
- PR 驗證不需要正式環境 token；smoke 建立暫存 SQLite 及本機 HTTP AI 契約服務。
- GitHub Actions 的遠端執行尚未驗證；需推送後檢查實際結果。

## 驗證範圍與剩餘工作

- 現有測試涵蓋預約、權限、聊天、離線同步、LINE、語音、展示資料及帳務等契約；不等同所有畫面已完成人工操作驗收。
- 隔離 smoke 涵蓋住戶認證、管理員診斷權限、預約建立／查詢／取消、AI 失敗不偽造回覆及成功回覆持久化。靜態 Web 檢查僅驗證輸出 HTML 與圖示，不是瀏覽器端到端測試。
- 真實 AI、LINE、NLP 模型及實體 IoT 需各自配置後再做外部整合驗收。
- 錢包加值仍因未設定付款服務而停用，不能標示付款流程完成。
- 正式登入與 demo token 的上線邊界、備份還原、實機語音及跨角色瀏覽器流程仍需獨立驗收。

## 重現方式

依序執行 `npm ci`、`npm run type-check`、`npm run lint`、`npm run test:coverage`、`npm run web:build`、`npm run smoke:system`。
Python NLP 不包含在目前 Node CI。本輪 `python -m pytest -q nlp-service --disable-warnings` 未完成，不能宣稱通過。該目錄的 `test_models.py` 包含模型下載／推理，`test_service.py` 直接連線 `localhost:8000`；需先備妥模型與運行中的 NLP 服務，再做整合驗收。

## 物業後台缺口修正（2026-09-08）

- 設施新增／修改驗證名稱、整數容量、HH:MM 時間及正整數時段長度；避免零長度造成時段查詢無限迴圈。
- 停用設施不提供可預約時段，住戶列表同時辨識 false 與 SQLite 的 0；時段容量計入不同起始時間的重疊預約。
- 有預約歷史的設施拒絕刪除，提示改為停用；新增位置、規則、預約時長編輯。
- 預約重新確認共用容量鎖與容量檢查；不存在的預約／工單拒絕更新或刪除；工單重開清除結案時間。
- 後台工單可編輯負責人與優先級；三個管理頁使用頁面內操作結果，設施／工單刪除改為頁面內確認。
- 住戶預約與工單每 10 秒重新查詢，回到網頁時重新查詢；同一客戶端設施異動會刷新列表、詳情與可用時段。
- 擴充隔離 smoke，實際透過 HTTP API + SQLite 驗證設施新增修改、住戶預約、物業更新、住戶讀取及工單結案重開，全數通過。
- 瀏覽器點擊驗收尚未完成：工具初始化失敗（e.nodeRepl?.setResponseMeta is not a function）。不能以建置或 API smoke 代替瀏覽器／手機驗收。

## 住戶取消流程（2026-09-08）

我的預約已改為頁面內取消確認，顯示實際設施名稱、讀取錯誤與重新載入。取消結果區分伺服器確認與等待同步；網路傳輸失敗可排隊，離線儲存失敗則顯示錯誤，不宣稱成功。取消中與已有佇列的預約避免重複提交。

後端在鎖內重新檢查所有權與完成狀態，住戶不能取消已完成預約；已取消的重送請求視為成功且不重寫。新增 13 項測試，全套 678 項、型別、lint、Web 建置及 SQLite smoke 通過。瀏覽器／手機實際點擊驗收仍未完成。

## S1 家戶基礎（2026-11-30）

家戶、邀請碼、同意紀錄帳本、`households` tRPC 路由、住戶家戶管理頁與示範資料已完成。遷移為 `0021_households.sql`、`0022_legal_consents.sql`；示範資料由 `showcaseHouseholdSeed.ts` 建立社區 `JR-DEMO`（精銳示範社區）與一戶，含管理者（示範住戶）、成員與兒童各一，管理者與成員各有 `privacy_notice`、`service_terms` 兩列 `accept`、兒童一列由管理者代理的 `child_guardian`（通路皆為 `admin`），共 5 列同意紀錄。重跑種子不會新增任何資料列。

| 項目 | 結果 |
|---|---|
| Vitest | 132 個測試檔、960 項測試通過（含最終審查修正） |
| TypeScript | `npm run type-check` 通過 |
| ESLint | `npm run lint` 通過 |
| Web 靜態輸出 | `npm run web:build` 通過 |
| 隔離系統 smoke | 通過；新增種子連跑兩次與 `households.mine` 回傳 3 位成員（管理者、成員、兒童）且不需補同意 |

- 法務文字是草案，等待法務審閱；版本字串為 `draft-2026-11-30`，標題皆標示「（草案，待法務審閱）」。`APP_PROFILE=production` 下，只要現行文件仍是 `draft-` 版本就擋下加入；正式環境須先發布非草案版本才能開放加入。
- 法務文件與社區只能透過管理者 tRPC 程序建立：`households.publishLegalDocument`（發布文件版本，重複版本回 CONFLICT，生效時間不可早於現在 1 分鐘以上）、`households.createCommunity`（社區代碼重複回 CONFLICT），並以 `households.listCommunities` 查詢。目前沒有任何管理畫面。全新的正式資料庫在管理者呼叫這些程序之前，既沒有法務文件也沒有社區，因此無法加入家戶，`createHousehold` 也沒有可用的 `communityId`。
- 示範種子只在某份文件完全沒有任何版本時才發布草案，不會蓋掉已發布的正式版本；`APP_PROFILE=production` 下完全不發布草案。種子的家戶建置排在公設與設備之後，失敗時其餘展示資料照常建立，失敗原因回報在 `household.ok=false` 與 `household.error`。
- 加入後的同意也在伺服器端把關：有效且非兒童的成員若撤回或尚未同意最新版，`createInvite`、移除他人的 `revokeMember` 與 `updatePreferences` 回 PRECONDITION_FAILED；自行退出、關閉分享紀錄與關閉家戶推播不受影響。撤回個資告知時，同一交易內一併關閉分享紀錄。兒童帳號不能自行同意或撤回（FORBIDDEN），兒童模式於兌換兒童邀請碼時開啟，偏好設定 API 不接受修改。
- 本輪未部署任何環境，也未推送。
- LINE 的家戶推播傳遞屬於後續子專案 S7，本輪沒有實作。
- 家戶頁的瀏覽器操作驗收未進行；以上僅有單元、整合與 API 層 smoke。smoke 以路由 caller 驗證 `households.mine`，不是經 HTTP 以管理者登入，因為共用示範 token 對應固定使用者，個人 token 需設定 LINE。
- 本工作過程修掉兩項安全問題：已被移除的管理者所建立的邀請碼會被拒絕（移除時一併失效其未使用邀請，兌換時也驗證建立者仍是有效管理者），且邀請碼有效時間限制在 1 分鐘至 7 天；成員異動（建立家戶、加入、移除）時，「與家戶分享個人紀錄」的選擇一律重設為不分享。
