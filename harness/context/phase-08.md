# TASK-08 GitLab Group 工作台

- 核准版本為 TASK-08 v2。使用者於 2026-12-01 回覆「請開始執行」。
- 基準為 `d94875aa184804211c741788d934c1fc5369721d`。開始時 staged、unstaged 和未追蹤清單均為空，已在工作區外保存各允許路徑的存在狀態及 SHA-256。
- 實作範圍及驗收見 [核准計畫](../PLAN.md#task-08--req-11req-12req-13--ac-11ac-12ac-13)。

## 交付驗證

- 候選為 `sha256:471aa729dc118da7397784403db2995ddb9f591ef787e3fefb3a096f85da94e4`。依路徑排序後，由 11 個擴充套件交付檔的 SHA-256 清單計算。實際工作樹變更共 14 條，符合核准範圍。
- 舊版執行 `node --test --test-name-pattern 'group pages keep|connecting GitLab allows' test/gitlab.test.cjs test/extension.test.cjs`，兩項皆按預期失敗。舊版連線流程進入專案看板設定，GitLab client 缺少 Group Issue 讀取。最終同兩項與其他範圍測試均通過。
- 在 `vscode-extension` 執行 `npm.cmd run compile` 及 `node --test test/extension.test.cjs test/gitlab.test.cjs`，69 項通過，退出碼 0。一般 Windows 權限執行 `npm.cmd test`，204 項通過，退出碼 0。既有 junction 案例包含於通過結果。
- Extension Development Host 使用 `node .\test\gitlab-fixture.cjs` 的回環 API、假 PAT 和獨立 VS Code 設定目錄。8 項通過，涵蓋同號 Issue、快覽與文字呈現、Group Board、搜尋與鍵盤操作、MR 角色篩選與詳情、重開保留偏好、中文組字、窄版高對比及原生側欄。以 WinApp 擷取並目視核對候選截圖。三份介面結果與截圖保存在本機忽略的 `vscode-extension/node_modules/.cache/task-08/`。測試視窗及 fixture 程序已關閉。
- `git -c core.autocrlf=false diff --check d94875aa184804211c741788d934c1fc5369721d` 通過。 `py -3 -B harness/validate_harness.py --repo .` 的 14 組實際與核准路徑驗證及交付紀錄驗證通過。
- 正式 GitLab 與 Codex 端對端 smoke 屬另行授權的驗收。這次交付以本機 fixture 驗證 GitLab 介面與 VS Code 操作，以 RunManager 及驗證測試核對執行設定。

## 審查與回歸

| 編號 | 項目 | 證據 |
| --- | --- | --- |
| CR-001／EX-001 | 工作台與 Quick Pick 重入依快取期限重讀 | 假時鐘測試核對 60 秒期限、卡片移動回呼及保留選取。已驗證。 |
| CR-002 | 窄版由原生列項切到正確詳情分頁 | 檢查首次發布的分頁與項目類型，並在高對比窄版從原生命令開 MR。已驗證。 |
| CR-003 | 中文組字和連續清除搜尋的同步 | 保留同一輸入欄，實際驗證刷新時維持組字，完成組字後才篩選。已驗證。 |
| CR-004／EX-002 | 第一頁更新與第二頁或 Group Board 選取的競態 | 兩項舊版復現與第三輪發現的慢速刷新取得紅綠對照。明確選取保留所在頁並取消進行中的首頁替換。兩位評審定點複核，確認詳情保留且換 Group 時舊操作失效。已驗證。 |

依 delivery-review 分別執行需求與程式碼的三輪獨立唯讀審查。原生 review-agent 技能在此環境不可用，程式碼審查採 delivery-review 的規則。第三輪發現 CR-004 的慢速刷新情境後，在核准的實作範圍內修正並做定點獨立複核及全套重跑。AC-11 至 AC-13 的最終證據均齊備。

測試品質檢查涵蓋 21 個有變更的頂層案例和 144 個直接斷言。以實際項目 ID、查詢條件、請求中止、Memento 狀態及執行參數驗證行為。測試分析檔保存在本機忽略的測試快取。

## 2026-12-01 交付覆核

依 `delivery-review` 對 TASK-08 v2 再執行兩輪需求與程式碼的獨立唯讀審查，沿用基準 `d94875aa184804211c741788d934c1fc5369721d`。原生 `review-agent` 在此環境不可用，由獨立程式碼評審按 `delivery-review` 規則審查完整差異。

- 第 1 輪核對原候選 `sha256:471aa729dc118da7397784403db2995ddb9f591ef787e3fefb3a096f85da94e4`，一般 Windows 全套測試 204/204。兩位評審另行復現下列兩項 AC-12 的 P2 阻擋，裁決為 FAIL。
- 第 2 輪核對新候選 `sha256:bddfcd62a7c09e46350a0993cec7b3b78cb669a45726b3cb077ffe06bd2e5f38`。11 個擴充套件交付檔的 SHA-256 與清單一致，14 條實際變更路徑均在核准範圍。兩位評審複驗修正及完整差異，裁決為 PASS。

| 編號 | 影響 | 第 1 輪復現 | 第 2 輪修正與驗證 |
| --- | --- | --- | --- |
| EX-003 | P2，REQ-12／AC-12，阻擋 | 偏好寫入待確認時修改搜尋並切換 Group A → B → A，畫面恢復成較舊的 `rollout`。 | 按原偏好鍵讀取最新待寫快照，維持序列化儲存及失敗回復。`reselecting a Group restores preferences that are still waiting for persistence` 驗證畫面先恢復 `subgroup`，儲存也留下相同值。VERIFIED。 |
| CR-005 | P2，REQ-12／AC-12，阻擋 | 啟用 Group Board 後刷新，已確認的兩筆 Issue 立即消失，Issue API 和 Board GraphQL 回傳 HTTP 503 後仍為空白。 | 同一範圍刷新時保留已確認成員，新分頁讀取完整後替換並清除已離開看板的詳情。`keeps confirmed Group Board rows through a failed refresh until new membership is complete` 通過。獨立評審另以延遲回應驗證切換 Group 和 Board。VERIFIED。 |

本次確認並結案 2 項，未解決、排除及延後均為 0。原結案項維持 VERIFIED。

| 需求與驗收 | 證據 | 結果 |
| --- | --- | --- |
| REQ-11／AC-11 | Group 與子群組清單、同號項目、共享排除、fork 與已刪除來源、改名、分頁、過期回應。 [GitLab 測試](../../vscode-extension/test/gitlab.test.cjs) | PASS |
| REQ-12／AC-12 | 本機 F5 8/8，另驗證看板成員與分頁、過期訊息、快速 Group 切換及雙 503 刷新。 [擴充套件測試](../../vscode-extension/test/extension.test.cjs) | PASS |
| REQ-13／AC-13 | 舊設定遷移及回復、專案看板重設、啟動資格、切換範圍與歷史執行綁定。 [擴充套件測試](../../vscode-extension/test/extension.test.cjs) | PASS |

- `node --test --test-name-pattern 'reselecting a Group|keeps confirmed Group Board' test/extension.test.cjs` 於修正前兩項按預期失敗，退出碼 1。`npm.cmd run compile` 後同兩項通過，退出碼 0。
- `node --test test/extension.test.cjs test/gitlab.test.cjs` 71/71，普通 Windows 權限 `npm.cmd test` 206/206，皆退出碼 0。
- 以 `node .\test\gitlab-fixture.cjs` 和假 PAT 重跑隔離 VS Code Extension Development Host。實際關閉與重開同一測試工作區，三份報告各通過 4、3、1 項。原生側欄的 Windows UI Automation 查詢於視窗就緒後重跑通過。三份結果、截圖及新候選指紋在本機 `vscode-extension/node_modules/.cache/task-08/delivery-review/`。測試視窗和 fixture 已結束。
- `git -c core.autocrlf=false diff --check d94875aa184804211c741788d934c1fc5369721d` 與 `py -3 -B harness/validate_harness.py --repo .` 的 14 組路徑及交付紀錄驗證通過。
