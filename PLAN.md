# EX-007 改善計畫 v2

## 核准與基準

- 2026-11-29，使用者在 v2 通過兩輪獨立計畫審查後回覆「請開始執行」，核准本版實作。
- 分支為 `main`，Git 基準為 `668e12f02b12c35a0520a13c92480b4d8c866c2e`。開始前沒有 staged 變更。前次交付審查的產品快照指紋為 `bc902543f6bd1cc3631729e92deca81cadeede05b857585f507d6238aaa26179`。
- 既有產品變更屬前次核准的 Extension 工作流程實作。已追蹤的變更為 `vscode-extension/README.md`、`package-lock.json`、`package.json`、`src/appServer.ts`、`src/extension.ts`、`src/git.ts`、`src/gitlab.ts`、`src/runStore.ts`、`src/runner.ts`、`test/appServer.test.cjs`、`test/git.test.cjs`、`test/runner.test.cjs`。既有未追蹤產品檔為 `vscode-extension/src/workflow.ts` 與 `vscode-extension/test/workflow.test.cjs`。
- `REVIEW.md` 是前次交付審查紀錄。`iterating-development-workflows-with-codex.md` 是使用者原有的參考文件。本次程式及測試差異限於 `vscode-extension/src/runner.ts` 與 `vscode-extension/test/runner.test.cjs`。

## 目標與範圍

修正 GitLab Board Extension 在候選已變更時仍可能移入 Doing 或寫入 Workpad 的問題。修正限於首次看板寫入與 Workpad 接續。階段仍以操作者核准的 Git tree 為準，首次看板操作與最終交付各自取得同意，並依現有流程保存本機實測證據。適用 `SPEC.md` §10.5、§11.5、§17.8 與迭代開發指引。 [交付審查](REVIEW.md#ex-007-的重現與修正範圍)

## 實作

- **TASK-02** 在 `beginPhase` 取用已保存的 `phaseApproval.tree`，將既有 `expectPhaseTree` 檢查帶到 Ready → Doing、Workpad 首次建立或重送，以及 Workpad 首次狀態更新。各點完成 GitLab 查證、適用的查重及重送確認和 `requireWrite` 後才比對候選，再檢查取消並直接送出請求。初次同步由 `beginPhase` 傳入檢查，交付與後續失敗狀態回報依各自的既有授權處理。 [Runner](vscode-extension/src/runner.ts#L618)
- **TASK-04** 將 Doing 與 POST 的檢查置於還原 `pendingMove`／`pendingCreate` 的送出前錯誤處理內。候選不符時以 `refreshPhasePreview` 更新預覽並清除本次階段核准，保留 `enter` 或 `workpad` 接續點。查無留言時保留原有的待確認紀錄，待重新核准後依既有流程再查重與確認重送。查到先前已建立的留言時，保存同一則留言的 ID 並清除已對帳的標記。候選不符時停在首次更新之前。讀取快照失敗或取消時沿用現有錯誤處理，寫入停在送出前。

## 驗收與交付

- **AC-02** 用現有 Runner 替身，在移到 Doing 前最後一次讀看板、首次建立 Workpad 的最後授權檢查、確認 Workpad 重送期間，以及首次更新內容確實需要變更的 Workpad 前變更候選。各情境比對遠端呼叫次數及狀態，驗證攔截點之後零寫入、零 Codex 實作回合，並保存新預覽與待核准狀態。 [測試替身](vscode-extension/test/runner.test.cjs#L206)
- **AC-04** 從 RunStore 重新載入後，驗證原有待確認標記及進度正確，普通重試維持零寫入。模擬前次 Workpad POST 結果不明。若兩次查重均查無，重新核准後還需重新確認，才准送出一次 POST。若第二次查重才找到原留言，保留 ID、清除已對帳標記，並在候選不符時停在 PUT 前。重新核准後只完成必要的移動或更新各一次，沿用同一則留言。已送出但回應不明的請求仍透過既有 GitLab 查詢對帳。
- **TASK-05／AC-05** 在 `vscode-extension` 先以 `npm.cmd run compile` 及 `node --test test/runner.test.cjs` 記錄新增回歸在修正前失敗、修正後通過，再執行 `npm.cmd test` 與 `git diff --check`。使用 `npx.cmd --offline --yes @vscode/vsce@3.6.2 package --allow-missing-repository` 重封裝，核對封裝內的 `out/runner.js` 與編譯輸出相符。從解包的 VSIX 在獨立 Windows Extension Host 啟動，確認擴充套件載入且「審查與核准」「重試」命令已註冊。同一修正快照通過交付複審後，在 `REVIEW.md` 補記測試、封裝 SHA-256 與 REQ-02／REQ-04 驗收證據，才關閉 EX-007。實際 GitLab smoke 僅在有授權的測試專案執行，無該環境時記為略過。
