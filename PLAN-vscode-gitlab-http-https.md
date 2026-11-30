# VS Code GitLab 看板支援 HTTP 與 HTTPS v3.1

## 核准與基準

- 2026-11-30，使用者在 v3.1 通過兩輪獨立唯讀複審後回覆「請開始執行」，核准本版實作。
- 分支為 `main`，Git 基準為 `c2e7beb61b057c853ae392c119937c5c43ba1c87`。開始時工作樹無已暫存、未暫存或未追蹤的變更。
- 預計變更 `vscode-extension/src/extension.ts`、`vscode-extension/src/gitlab.ts`、`vscode-extension/src/git.ts`、`vscode-extension/test/gitlab.test.cjs`、`vscode-extension/test/git.test.cjs` 和 `vscode-extension/README.md`。本計畫及獨立交付紀錄另存，保留既有 EX-007 文件。

## 需求

- **REQ-01** 在「設定 GitLab 看板」以明示的 `http://` 或 `https://` 站台網址連線。看板 API、Git 擷取與推送、Issue 和 MR 連結使用所填網址的協定。
- **REQ-02** 採用使用者選定的 GitLab Personal Access Token，具 `api` 範圍。既有 HTTPS 設定可直接使用。權杖處理適用 [SPEC.md §15.3](SPEC.md#153-secret-handling)。

## 實作

- **TASK-01 設定與 API**　「設定 GitLab 看板」接受完整的 `http://` 或 `https://` 網址，支援自訂埠及部署子路徑。先檢查原始輸入，拒絕網址內的帳密、查詢和片段，包含空分隔符，再正規化網址及移除結尾斜線。HTTP 的權杖輸入框會標明傳輸未加密。沿用 `/api/v4/personal_access_tokens/self` 驗證、REST `PRIVATE-TOKEN`、GraphQL `Bearer` 和 VS Code SecretStorage。API 遇到轉址時拒絕請求並提示正式站台網址。
- **TASK-02 Git 傳輸**　核對專案 ID、路徑與 GitLab 公告的 `http_url_to_repo`。遠端 Git 子程序透過 `GIT_ALLOW_PROTOCOL` 只允許該網址的協定。以既有的 `GIT_CONFIG_KEY_n`／`GIT_CONFIG_VALUE_n` 設定遠端專屬的 `followRedirects=false`，並在 HTTPS 設定 `sslVerify=true`、讀取既有 CA。HTTP 略過 CA 查詢。權杖透過綁定該遠端的 Basic 認證標頭傳送，與指令參數、紀錄及 Codex 工作程序隔離。
- **TASK-03 文件與相容性**　README 說明兩種網址範例、PAT 的 `api` 範圍及自管站台的 CA 設定。既有 HTTPS 設定可直接使用。API 與 Git 採同一正式站台，切換協定視為新連線。

## 驗收

- **AC-01** 用合成 PAT 驗證兩種協定的 REST、GraphQL 及 Issue／MR 連結。測試無效網址、權限不足、API 轉址，以及 Git 遠端的主機、埠、協定或路徑不符。
- **AC-02** 在既有 Git 測試覆蓋兩種協定的擷取與推送、含 `=` 的路徑、權杖標頭範圍和 HTTPS 憑證設定。用原生 Git 核對遠端專屬設定能覆蓋衝突的本機值。實作後執行 `npm.cmd test` 和 `git diff --check`。基準為沙箱內 146 項通過，另 1 項 Windows junction 測試在沙箱外單獨通過。

真實 GitLab 整合驗證需另行授權的測試專案。提交、推送、部署及真實 tracker 寫入依 [AGENTS.md](AGENTS.md) 另行授權。
