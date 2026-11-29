# Symphony GitLab Board 交付審查

## EX-007 v2 獨立再驗證

**PASS**。2026-11-29 再次執行一輪需求驗收與程式缺陷的獨立審查。核准計畫的必要驗收 **3/3** 通過，剩餘阻擋缺陷為 0。 [核准計畫](PLAN.md)

- Git 基準為 `668e12f02b12c35a0520a13c92480b4d8c866c2e`。範圍為 v2 的 Runner 寫入檢查及復原回歸，連同其直接呼叫端。14 個產品檔的快照指紋與前次驗收相同，為 `996D5AFB7AC7E4F1D36F9FEFED3C2EF14564DB912A0AF17BE2ABB3F1AB01460C`。
- 兩位獨立審查者分別驗收需求與檢查程式缺陷。當時的程式審查依 `delivery-review` 規則執行。本輪工作區更新為此審查報告。
- 技能路徑更正。先前查找 `$review-agent` 時漏查 `.system`，現已確認可讀取 `~/.codex/skills/.system/review-agent/SKILL.md`。

| 需求、任務及驗收 | 判定 | 本輪驗證 |
|---|---|---|
| REQ-02／TASK-02／AC-02 階段核准 | PASS | 獨立重跑新回歸 6/6 通過。Doing 移動、Workpad 建立或重送及首次更新皆在最後授權後比對核准 tree。候選變更時停在寫入與實作回合之前。 [寫入防護](vscode-extension/src/runner.ts#L618) [回歸](vscode-extension/test/runner.test.cjs#L747) |
| REQ-04／TASK-04／AC-04 寫入復原 | PASS | 重開執行後，普通重試維持零寫入。查無留言時保留待確認紀錄，第二次查重找到原留言時沿用 ID。程式審查的聚焦測試 13/13 通過，另於三個寫入點注入快照錯誤與取消的 6 個替身探針均通過。 [重送流程](vscode-extension/src/runner.ts#L1241) [復原回歸](vscode-extension/test/runner.test.cjs#L820) |
| REQ-05／TASK-05／AC-05 測試、封裝與啟動 | PASS | 重跑 `npm.cmd test`，退出碼 0、147/147 通過、零跳過。`git diff --check` 退出碼 0。既有 VSIX 的 9 個模組與本次重建產出逐一相符。解包後以 VS Code 1.148.0 的獨立 Extension Host 重跑啟動，退出碼 0，擴充套件已啟用且兩個指定命令已註冊。 [受驗 VSIX](vscode-extension/symphony-gitlab-board-0.1.3.vsix) |

EX-007 維持 **VERIFIED**，EX-006 與 CR-009 延續已驗證紀錄。本輪沒有新 Finding。受驗 VSIX 的 SHA-256 為 `47E9DAADA3570BD9797C7649789675B5D5BCF15EC706435E12ADE030E5CF6E64`，封裝 Runner 的 SHA-256 為 `E9BACEC030AF76B9F649B89E131CBC0BF7AADBDD5354611E06DB5A5D44E11433`。前次 v2 的修正前失敗證據與離線封裝紀錄保留於下節。真實 GitLab smoke 因沒有已授權的測試專案而略過。

## EX-007 改善計畫 v2 複審

**PASS**。需求驗收與程式缺陷兩路獨立複審均通過。核准的 v2 計畫有 **3/3** 組必要驗收取得實測證據。EX-007 已修正並驗證，剩餘阻擋缺陷為 0。 [核准計畫](PLAN.md)

- Git 基準為 `668e12f02b12c35a0520a13c92480b4d8c866c2e`。以本報告的第三輪產品快照為實作起點，這次的產品差異限於 Runner 及其回歸測試。
- 本次在同一個候選完成一輪獨立複審。當時的程式審查由獨立 reviewer 依 `delivery-review` 的缺陷審查規則執行。
- 受審產品指紋為 `996D5AFB7AC7E4F1D36F9FEFED3C2EF14564DB912A0AF17BE2ABB3F1AB01460C`，取自 14 個產品檔排序後的相對路徑及檔案 SHA-256 清單。封裝與啟動測試後已再次核對。

| 需求、任務及驗收 | 判定 | 複審證據 |
|---|---|---|
| REQ-02／TASK-02／AC-02 階段核准 | PASS | Doing 移動、Workpad 建立或重送及首次更新均於 GitLab 查證、操作者確認與寫入授權後比對核准 tree。替身在最後讀取、授權或確認期間改變候選時，未收到新的寫入或 Codex 實作回合。 [階段準備](vscode-extension/src/runner.ts#L618) [移動防護](vscode-extension/src/runner.ts#L1221) [更新防護](vscode-extension/src/runner.ts#L1308) |
| REQ-04／TASK-04／AC-04 GitLab 寫入復原 | PASS | 從 RunStore 重新載入後，普通重試維持零寫入。查無 Workpad 時保留待確認紀錄並須再次同意重送。第二次查重找到原留言時保存相同 ID 並清除已對帳標記。重新核准後每項必要寫入各執行一次。 [重送流程](vscode-extension/src/runner.ts#L1241) [復原測試](vscode-extension/test/runner.test.cjs#L820) |
| REQ-05／TASK-05／AC-05 測試、封裝與 Windows 啟動 | PASS | 修正後 Runner 104/104，完整套件 147/147。VSIX 內 9 個 JavaScript 模組與編譯輸出一致，包含 Runner。以 VS Code 1.148.0 從解包後的 VSIX 成功啟動 Extension 並註冊 `symphonyGitLabBoard.advanceWorkflow` 與 `symphonyGitLabBoard.retry`。 [受驗 VSIX](vscode-extension/symphony-gitlab-board-0.1.3.vsix) |

**EX-007／P2／REQ-02、REQ-04／VERIFIED**。最後一次比對使用同一個階段核准的 Git tree。候選變更時退回階段核准。尚未送出的操作還原預先保存的待確認標記，已找到的原留言可接續使用。兩路複審未提出新 Finding。PC-001 在計畫複審補上的兩條對帳路徑已由回歸驗證。EX-006 與 CR-009 沿用既有已驗證結論。

| 驗證 | 實際結果 |
|---|---|
| `npm.cmd run compile`、`node --test test/runner.test.cjs` | 編譯退出碼 0。修正前測試退出碼 1，五個新時序案例皆因多送出寫入而失敗，含外層重送測試共 98 通過、6 失敗。修正後退出碼 0，104/104 通過，零跳過。 |
| 新增時序回歸 | `waits for new phase approval when the candidate changes during the last Doing read`、`waits for new phase approval when the candidate changes during Workpad creation authorization`、`waits for new phase approval when the candidate changes during Workpad resend confirmation`（仍查無與第二次查重找到原留言）、`waits for new phase approval when the candidate changes during the first Workpad status read`。 [案例](vscode-extension/test/runner.test.cjs#L747) |
| `npm.cmd test`、`git diff --check` | 最終退出碼皆為 0。完整套件 147/147 通過，零跳過。預設 Windows 沙箱禁止 junction 建立，完整測試使用已核准的權限重跑。兩位 reviewer 分別獨立重跑 6 項新回歸與 15 項相關回歸，皆通過。 |
| `npx.cmd --offline --yes @vscode/vsce@3.6.2 package --allow-missing-repository` | 使用 Windows 主機的離線快取，退出碼 0。VSIX 含 429 檔，SHA-256 為 `47E9DAADA3570BD9797C7649789675B5D5BCF15EC706435E12ADE030E5CF6E64`。封裝內 `out/runner.js` 的 SHA-256 為 `E9BACEC030AF76B9F649B89E131CBC0BF7AADBDD5354611E06DB5A5D44E11433`，與編譯產出相符。 |
| Windows Extension Host | 解包受驗 VSIX，以獨立設定目錄啟動 Extension Host，退出碼 0，回報 Extension 已啟用且兩個指定命令已註冊。 |
| 真實 GitLab smoke | 略過。依 `SPEC.md` §17.8 與 v2 計畫以已授權測試專案為條件。本次透過替身核對請求與對帳。 |

## 前次交付審查結論

**BLOCKED**。第三輪獨立審查重現 EX-007 的剩餘缺陷。候選在 GitLab 寫入前變更時，Extension 仍可能先移動 Issue 或建立及同步 Workpad，再退回階段核准。本次審查已達三輪上限。

- 審查日期為 2026-11-29，採 Asia/Taipei 時區。
- 核准基準為對話中的第 4 版計畫。Git 基準為 `668e12f02b12c35a0520a13c92480b4d8c866c2e`，分支為 `main`。
- 產品範圍為 `vscode-extension/` 下的 14 個變更檔，含新增的 `workflow.ts` 與 `workflow.test.cjs`。迭代開發文章是原有的使用者檔案。
- 兩位獨立 reviewer 每輪分別核對需求交付及程式缺陷。當時的程式審查依 `delivery-review` 規則執行。
- 受審產品指紋為排序後的檔案 SHA-256 清單再取 SHA-256。第一輪為 `bc02295ead068d87d4cde4b18ba48046b4fdb7c73f018555a4de2f3c804448b9`，第二輪為 `ae9a35ecd29dd3098a7ad76a7c009c463bb55e381f5df141231b82e12f692ef3`，第三輪為 `bc902543f6bd1cc3631729e92deca81cadeede05b857585f507d6238aaa26179`。

## 前次需求與驗收

完整驗證 **3/5** 組需求。階段核准與 GitLab 寫入復原仍有 EX-007。

| 需求、任務及驗收 | 判定 | 觀察證據 |
|---|---|---|
| REQ-01 / TASK-01 / AC-01 工作流程、唯讀規劃及隔離 | PASS | 固定 Git blob、嚴格 Liquid 與正規化 Issue 測試通過。實體 Windows junction 被攔截。CLI `0.170.0` 已實測允許讀檔、拒絕寫入及本機回環連線。 [規劃入口](vscode-extension/src/runner.ts#L651) [App Server](vscode-extension/src/appServer.ts#L110) |
| REQ-02 / TASK-02 / AC-02 手動派工與逐階段核准 | PARTIAL | 兩階段、過期核准、拒絕、取消及重開通過。App Server 啟動時的候選漂移現會攔截。最接近 Doing 或 Workpad 寫入時的漂移仍可造成副作用。 [核准與執行](vscode-extension/src/runner.ts#L440) [啟動回歸](vscode-extension/test/runner.test.cjs#L714) |
| REQ-03 / TASK-03 / AC-03 Red、Green、重構與實測證據 | PASS | 被 Git 忽略或缺漏的輸入會阻擋 Red。Git 正規化成同一 tree 時，檔案原始內容變更仍能被偵測。測試準備、Red 與 Green 的前置檢查和已保存測試快照的接續行為通過。 [測試指紋](vscode-extension/src/git.ts#L172) [三處漂移回歸](vscode-extension/test/runner.test.cjs#L680) [Red 接續回歸](vscode-extension/test/runner.test.cjs#L738) |
| REQ-04 / TASK-04 / AC-04 同 SHA 交付與寫入復原 | PARTIAL | 同 SHA 重驗、重新核准、遠端 SHA 漂移和舊紀錄回歸通過。不明 Workpad 請求重送確認期間的候選漂移仍會在寫入後才被識別。 [重新核准回歸](vscode-extension/test/runner.test.cjs#L857) [重送確認](vscode-extension/src/runner.ts#L1238) |
| REQ-05 / TASK-05 / AC-05 測試、封裝與 Windows 啟動 | PASS | 完整測試 141/141、VSIX 重封裝、9 個模組比對與獨立 Extension Host 啟動均通過。實際 GitLab 寫入需有授權測試專案，本次驗收使用替身。 |

## 前次缺陷紀錄

| ID | 優先級 | 關聯 | 輪次 | 狀態及證據 |
|---|---|---|---|---|
| EX-006 | P2 | REQ-03 / AC-03 | 1–3 | VERIFIED。真實 Git 重現被忽略的輸入變更時 tree 和指紋仍相同。現核對宣告輸入可由 Git 快照追溯，並比對工作目錄原始位元。缺漏檔、忽略檔和 Git 正規化反例均通過。 [新增 Git 回歸](vscode-extension/test/git.test.cjs#L152) |
| CR-009 | P2 | REQ-02 / AC-02、REQ-03 / AC-03 | 1–3 | VERIFIED。用記憶體替身重現 Red 存證後仍可在不同 tree 發出實作。現於測試準備、Red 命令與 Green 提示送出前重核。三個時序反例均通過。 [新增執行回歸](vscode-extension/test/runner.test.cjs#L680) |
| EX-007 | P2 | REQ-02 / AC-02、REQ-04 / AC-04 | 2–3 | CONFIRMED，阻擋。已修正 App Server 啟動階段的漂移，並通過保存測試準備快照的接續測試。第三輪的新實測顯示最後寫入前仍可發生漂移，因此重新開啟。 [核准的起始 tree](vscode-extension/src/runner.ts#L450) [開始階段](vscode-extension/src/runner.ts#L618) |

### EX-007 的重現與修正範圍

用實際編譯的 `RunManager` 與測試替身重現以下兩個時序。探針退出碼為 0，表示它成功觀察到缺陷。

1. 核准第一階段後，在 Doing 寫入前最後一次 `readWriteState` 期間改變候選。替身收到 `move`，Issue 進入 Doing，接著執行才退回 `phaseApproval`。 [Doing 寫入](vscode-extension/src/runner.ts#L1218)
2. 第一次 Workpad 建立請求結果不明。重試時，在 `confirmMissing('workpad')` 等待確認期間改變候選。替身收到建立與初始狀態更新請求，接著執行才退回 `phaseApproval`。 [重送確認](vscode-extension/src/runner.ts#L1244) [狀態更新](vscode-extension/src/runner.ts#L1304)

兩個案例都攔截了後續實作，但 GitLab 寫入已發出。最小修正是在 Doing 移動、Workpad 建立或重送、初次狀態同步的最後寫入前檢查，於遠端查證與操作者確認之後再比對階段的核准 tree。兩個重現時序應成為回歸測試，確認候選漂移時保持原 GitLab 狀態及待確認的寫入紀錄。

### 前次審查紀錄

前次實作審查的 EX-001 至 EX-005 與 CR-001 至 CR-008 保留已驗證結論。CR-002 和 EX-004 為同一項計畫或 Git tree 證據遺失，CR-006 和 EX-002 為同一項驗證命令編序。未發現推翻其他已關閉項目的新證據。此輪沒有延後或接受風險的項目。

## 前次實際驗證

| 驗證 | 觀察結果 |
|---|---|
| 第一輪 `npm.cmd test` | 退出碼 0，132/132 通過。原 VSIX 的 9 個產出模組逐一與重建結果相符。 |
| EX-006 與 CR-009 聚焦回歸 | 7 個案例修正前失敗，修正後通過。第二輪完整測試 139/139 通過。 |
| EX-007 聚焦回歸 | 第二輪候選的啟動漂移及測試準備接續兩個案例失敗。第三輪候選的這兩項及 CR-009 相關案例共 6/6 通過。 |
| 最終 `npm.cmd test` | 退出碼 0，141/141 通過，0 個跳過。 |
| `git diff --check` | 退出碼 0。最終產品指紋與交予 reviewer 的快照相同。 |
| `npx.cmd --offline --yes @vscode/vsce@3.6.2 package --allow-missing-repository` | 退出碼 0。重新封裝包含 YAML、LiquidJS 與 9 個相符的編譯模組。 |
| Windows 封裝啟動 | 從 VSIX 取出的 Extension 在獨立暫存 Extension Host 成功啟動，命令和設定皆可讀取。App Server 模組與先前完成 CLI `0.170.0` 真實 Windows 沙箱測試的版本位元一致。 |
| GitLab 寫入驗收 | 以替身驗證成功交付、SHA 對帳及 EX-007 的兩條失敗路徑。實際寫入需有授權測試專案，本次缺該環境。 |

受審 VSIX 為 `vscode-extension/symphony-gitlab-board-0.1.3.vsix`，SHA-256 為 `2452AF2A1503F0D772040CB73DDFE072F8279BD2DF8C2F3D6B8689663D557F38`。三輪用盡後，產品維持第三輪可追溯快照。
