# VS Code GitLab 看板 HTTP 與 HTTPS 支援交付審查

- **PASS**。依核准的 v3.1 完成一輪交付審查，兩位獨立唯讀審查者分別核對需求與程式差異。原生 `$review-agent` 未安裝，缺陷審查由獨立審查者依 delivery-review 規則完成。
- Git 基準為 `c2e7beb61b057c853ae392c119937c5c43ba1c87`。以計畫與六個產品檔依路徑排序，對每個檔案的 SHA-256 記錄 `路徑 雜湊\n` 後計算候選 SHA-256。最終候選為 `sha256:b2295fbc83a82fab7ed99cecc72ac4b9b423f0bedcc9d01246795debc6336d87`。[核准計畫](PLAN-vscode-gitlab-http-https.md)

## 需求與驗收

| 項目 | 證據 | 結果 |
|---|---|---|
| REQ-01、TASK-01、AC-01 | 設定接受兩種完整網址。合成 PAT 測試驗證埠、部署子路徑、看板 API、Issue 與 MR 連結，並拒絕不符的 Git 遠端與 API 轉址。[設定入口](vscode-extension/src/extension.ts) · [GitLab 測試](vscode-extension/test/gitlab.test.cjs) | PASS |
| REQ-02 | 以 PAT 自查確認 `api` 範圍，REST 與 GraphQL 使用同一權杖。以替身 VS Code API 執行已註冊設定命令，核對兩種協定的遮罩輸入、看板選擇、工作區設定及 SecretStorage。[GitLab client](vscode-extension/src/gitlab.ts) | PASS |
| TASK-02、AC-02 | 使用暫存倉庫驗證兩種協定的 fetch 與 push、URL 專屬權杖、含 `=` 的部署子路徑、HTTPS CA 傳遞與權杖隔離。原生 Git 查詢確認轉址與 TLS 設定蓋過衝突的本機值。[Git 傳輸](vscode-extension/src/git.ts) · [Git 測試](vscode-extension/test/git.test.cjs) | PASS |
| TASK-03 | README 包含網址範例、PAT 權限、HTTP 傳輸與 HTTPS CA。執行識別包含站台網址，既有 HTTPS 設定可直接使用。[設定說明](vscode-extension/README.md) | PASS |

## 驗證紀錄

- 修正前的聚焦測試重現 HTTP 地址被拒絕、空分隔符被接受、Git 協定限制缺少及 HTTP 路徑仍讀取 CA。
- 修正後，指定新回歸測試的 `node --test --test-name-pattern` 執行 18 項，退出 0。
- 加強 CA 路徑斷言後，最終候選的 `npm.cmd test` 退出 0。TypeScript 編譯成功，164 項通過，失敗及跳過各為 0。完整測試在具有 Windows junction 權限的環境執行。
- `git diff --check` 退出 0。替身 VS Code API 的設定命令檢查退出 0。真實 GitLab 整合待有另行授權的測試專案。[SPEC.md §17.8](SPEC.md#178-real-integration-profile-recommended)

## 審查發現

| 編號 | 需求與位置 | 證據與處理 |
|---|---|---|
| CR-001 · 建議 | REQ-01／AC-02 · [Git 測試](vscode-extension/test/git.test.cjs) | **DEFERRED**。本機 bundle 替身核對傳輸函式的遠端參數和 Git 設定。檢閱 fetch／push 呼叫端已確認該網址同時用於 Git 指令參數，故此測試補強為非阻擋項。 |

## 2026-11-30 獨立複審

- **PASS**。基準為 v3.1／`c2e7beb`，重算候選 SHA-256 與上方相符。兩位獨立唯讀審查者完成本次一輪需求與程式差異複審，原生 `$review-agent` 未安裝。2 項需求、3 項實作任務及 2 項驗收皆通過，阻擋項為 0。
- 在 Windows 重跑 `npm.cmd test`，退出 0。164 項通過，失敗及跳過各為 0。對基準執行 `git -c core.autocrlf=false diff --check c2e7beb`，退出 0。
- 以合成 PAT 及暫存倉庫，在 `127.0.0.1` 啟用 Windows 原生 Git HTTP 後端。編譯後的 `GitRepository.pin` 與 `push` 成功使用含 `=` 的 URL 擷取和推送，分支 SHA 及認證標頭皆符合預期。即使本機 Git 設定允許該網址轉址，收到 302 後仍只有第一個請求。檢查退出 0。
- CR-001 仍為非阻擋的測試替身補強建議。本次原生 Git 實測已核對目前候選的實際遠端參數。真實 GitLab 整合待有授權的測試專案。
