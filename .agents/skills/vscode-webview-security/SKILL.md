---
name: vscode-webview-security
description: 實作或審查 VS Code Extension Webview 安全性：CSP、nonce、localResourceRoots、asWebviewUri、嚴格 message 驗證、Secrets、工作區信任及 XSS 防護。
---

# Webview 安全性 Guardrails

## 預設拒絕

- `default-src 'none'`，僅為需要的資產開放 `style-src ${webview.cspSource}`、`script-src 'nonce-${nonce}'` 等。
- 資源經 `webview.asWebviewUri`、`localResourceRoots` 指定最小 media 目錄；不要直接使用本地檔案 `file://` 或不受控網址。
- 避免 inline script/style 與 `unsafe-eval`、`unsafe-inline`；第三方字體 / CDN / iframe 都需有明確原因。
- 若不需要 scripts，設定 `enableScripts:false`。

## Host 端安全邊界

- Webview 是不可信 UI：對每個 message 進行 schema、字串長度、作用 Repo 和授權驗證；不要直接執行 webview 提供的命令、shell 或路徑。
- 使用 `vscode.workspace.isTrusted` 做適當的 workspace trust gating；不得以它取代權限或輸入驗證。
- Token、GitLab Personal Access Token 或 Codex Session 秘密只存在 Host/SecretStorage，禁止放在 HTML、postMessage、localStorage、logs。
- 請求和回覆使用 correlation ID，取消和逾時需能回報到 UI；需要跨 Webview 訊息時避免把 A workspace 的資料送到 B。

## Cross-site scripting

- 文字顯示使用 DOM API 的 `textContent`；若確實呈現 Markdown/HTML，必須依實際 renderer 採用 sanitizer，不直接信任模型或 GitLab 回傳內容。
- 圖示、URL、檔名、diff、錯誤字串都應視為外來資料。
- `vscode.env.openExternal` 只對經過驗證的 `https`、允許的 host 開啟；避免任意 URI scheme。

## 驗收

測試惡意 `<script>`, `onerror`, Javascript URL、長訊息、未知 message type、跨 Repo id、斷線、Extension Host reload、Webview 重開。記錄 CSP violation 和 host validation 的測試結果。

官方依據：https://code.visualstudio.com/api/extension-guides/webview#security
