# Symphony 0.3.3 資安檢視報告

- 檢視日期：2026-12-17
- 檢視對象：0.3.3 原始碼、設定、npm lockfile、測試與初始 VSIX `symphony-gitlab-0.3.3-1797511050320-0469f227.vsix`；另含 2026-12-17 依賴修補後工作樹及重新封裝 VSIX `symphony-gitlab-0.3.3-1797516077856-57374b4e.vsix`
- 範圍：GitLab 權杖與 TLS、Codex 信任邊界、程序及檔案操作、Webview 訊息與 XSS、依賴弱點、封裝內容。
- 威脅假設：GitLab Issue／專案內容、工作區檔案與 Webview 訊息可能含惡意輸入；使用者電腦和 VS Code 本身未遭入侵。

## 結論

本次範圍內仍不能將此版本判定為「沒有資安疑慮」。原始檢視發現的 SEC-01（GitLab HTTPS 憑證驗證預設關閉）尚未修補；原始封裝工具依賴樹的 7 項 npm Moderate advisory 已依本次修補更新並通過修補後 audit。SEC-01 影響使用者連線時的伺服器身分驗證；SEC-02 原屬建置／封裝相依套件，沒有出現在執行期依賴檢查中。

另有 Codex 提示注入的殘餘風險：惡意 Issue 可能影響任務工作目錄內的程式碼變更。預設受限沙箱、網路停用及發布前人工確認降低了影響，但無法保證模型忽略所有惡意指示。本次未發現 Critical 或 High 等級問題；這是範圍限定的程式碼檢視，不是「絕無弱點」的證明。

## 發現

### SEC-01 — Medium：GitLab TLS 憑證驗證預設關閉

`package.json:329-334` 將 `symphony.gitlabVerifyTls` 預設為 `false`；`src/extension.ts:168` 在未設定時也回退為 `false`。`src/controller.ts:169-175` 只在該值明確為 `true` 時啟用驗證，`src/gitlab.ts:88-100` 對 HTTPS 傳入 `rejectUnauthorized: false`，Git 傳輸也會在 `src/git.ts:187` 設定 `http.sslVerify=false`。

連線 UI 及 README 會提示使用者，且必須選擇繼續；這降低了意外風險，但沒有改變一般預設。若使用者在不可信網路上接受連線，中間人可能冒充 GitLab、取得以 `Private-Token` 傳送的 API 權杖，並讀取或竄改傳輸中的私有程式碼及資料。使用者明確選用 HTTP 時，程式也會警告權杖與程式碼將以明文傳送。

**建議：**將 HTTPS 憑證驗證設為預設開啟；私人 GitLab 使用者可設定受信任 CA。若必須保留略過驗證的相容模式，應讓使用者明確、逐一設定，而非在未設定時採用不驗證。

證據：`src/gitlab.ts:88-100`、`src/git.ts:177-188`、`src/controller.ts:169-175`、`src/extension.ts:168, 401-409`、`README.md:11`。現有測試 `test/installed-extension.cjs:22` 也明確斷言預設值為 `false`。

### SEC-02 — Medium（已修補；原始檢視為 npm Moderate）：封裝工具的建置期依賴有 7 項 advisory

原始檢視時 `npm audit --json` 回報 7 項 Moderate advisory，依賴鏈都來自當時的開發用 `@vscode/vsce@3.9.2`（`package.json:639`），包括：

- `css-what@6.2.2`：選擇器結構字元處理問題，以及深層巢狀選擇器解析／序列化造成堆疊耗盡：[GHSA-4x64-245j-54h4](https://github.com/advisories/GHSA-4x64-245j-54h4)、[GHSA-2xp8-p559-r942](https://github.com/advisories/GHSA-2xp8-p559-r942)、[GHSA-9j36-46c5-8qff](https://github.com/advisories/GHSA-9j36-46c5-8qff)。
- `glob@13.0.7`：ignore pattern 的資源耗用，以及工作目錄含大括號時忽略規則可能失效：[GHSA-qxr8-q827-836c](https://github.com/advisories/GHSA-qxr8-q827-836c)、[GHSA-c6wh-w8c3-cv3g](https://github.com/advisories/GHSA-c6wh-w8c3-cv3g)。
- `minimatch@10.2.6`：pattern 放大造成資源耗用，以及 escape 結果與字面值不符：[GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249)、[GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4)。

**影響範圍：**`npm audit --omit=dev --json` 為 0 項。VSIX 由 `scripts/package.cjs` 以 `--no-dependencies` 封裝，檔案清單也沒有 `node_modules`，所以這些弱點不會直接隨擴充套件執行。它們仍會增加建置／封裝流程處理來源檔案時的風險。

**修補狀態（2026-12-17）：**已升級 `@vscode/vsce` 至 `4.1.1`，並在 `package.json` 的 scoped `overrides` 將它使用的 `minimatch` 固定為 `11.0.13`。原計畫的 `minimatch@11.0.8` 受後續公告 [GHSA-3924-r96c-gp9w](https://github.com/advisories/GHSA-3924-r96c-gp9w) 影響（11.0.6 至 11.0.9）；因此選用已修補的 11.0.13。`npm ls @vscode/vsce minimatch --all` 確認實際解析為 `@vscode/vsce@4.1.1` 與其 `minimatch@11.0.13`。

修補後 `npm audit --json` 與 `npm audit --omit=dev --json` 均為 0 項。`npm run package` 已成功以新版本封裝，`npm run test:vsix` 的安裝、啟動與內含 workflow／TypeScript core 驗證通過；詳見「驗證結果」。

### SEC-03 — Informational：不可信 Issue 可影響 Codex 的程式碼變更

`src/core.ts:172-182` 將 Issue 欄位序列化為 JSON 後交給 Codex，並附上 repository `WORKFLOW.md` 指示。JSON 格式能避免一般字串拼接錯誤，但不能建立 LLM 的指令隔離；Issue 或工作流程文字仍可能包含提示注入。

已確認的緩解措施包括：受限預設使用 workspace-write、停用網路及多種外部工具（`src/workflow.ts:62-98`、`src/codex.ts:282-307`）；自動任務未啟用 `advancedAuto` 時會退回 restricted policy；執行前會檢查 Codex 回報的沙箱範圍（`src/agent.ts:512-590`）。變更保留在本機 checkout，發布需由使用者檢視摘要並再次確認（`src/extension.ts:504-532`）。

因此，惡意 Issue 仍可能使 Codex 在任務目錄內產生不安全變更；本次沒有發現它能直接略過擴充套件的發布確認。請只讓可信任來源的 Issue 進入自動派送，並在發布前檢視完整 diff。開啟網路、進階自動化或外部工具會擴大此信任邊界。

## 已確認的控制與封裝檢查

- GitLab API 不跟隨 3xx；專案 clone URL 會比對設定的 GitLab origin 與專案路徑。Git subprocess 停用 hooks，並限制可使用的 Git transport；權杖經環境設定交給 Git，而非直接置於命令列參數。
- 權杖使用 VS Code SecretStorage；私有工作資料使用 AES-256-GCM 加密；日誌會遮蔽已知權杖。工作區未受信任時，Codex 執行與發布會被拒絕。
- Webview 使用 nonce CSP，動態文字以 `textContent` 顯示；訊息 handler 限定訊息型別、大小、revision 與可執行 action。本次搜尋未發現 `innerHTML`、`eval` 或 `new Function` 使用。
- `safePath` 與 Git 工作目錄管理會拒絕路徑穿越、符號連結及越界檔案。檢視到的測試憑證私鑰是 `test/fixtures` 的公開本機測試材料，`test/host.test.cjs:209` 有註記，未包含於 VSIX。
- VSIX 記錄驗證成功：SHA-256 `2b9c62cf54fd07f3b8c86fd8f1d31e87d69115995f13195648e51e0721b45e57`，來源摘要 `d22722bc57ffbc1ba7b3a6791b2c9940f1599bd86ef9b63b0ea3e066e9f79714`。封裝含 38 個 ZIP 項目；檢查未發現 `glpat-` 權杖字串或常見 PEM 私鑰標頭。

## 驗證結果

- 修補前 `npm audit --json`：7 項 Moderate，均在開發／封裝依賴樹。
- 修補後 `npm audit --json` 及 `npm audit --omit=dev --json`：皆為 0 項。
- 修補後 `npm ls @vscode/vsce minimatch --all`：`@vscode/vsce@4.1.1`、`minimatch@11.0.13 overridden`。
- 修補後 `npm test`：154 項通過，0 失敗。
- 修補後 `npm run package`：成功；產生 `symphony-gitlab-0.3.3-1797516077856-57374b4e.vsix`，38 個項目，SHA-256 `76df6f7b0b886f00761f46e50e16429d1884cec2d297b16f7c5b91378a20b7ef`。
- 修補後 `npm run test:vsix`：VSIX 安裝、啟動及內含 workflow／TypeScript core 驗證通過。
- 修補後 `npm run test:extension`：VS Code 啟動 Symphony、命令註冊及 TypeScript 排程器測試通過。
- 修補後 `npm run test:dashboard`：兩次嘗試均因 Chrome headless 子程序逾時（`spawnSync ... chrome.exe ETIMEDOUT`）而未完整結束；因此本次無法確認完整 Dashboard／Studio UI 情境。第一次輸出中的 XSS 探針回報 clean，但不足以視為整套測試通過。

## 限制

本次未執行即時 GitLab 或 Codex 服務測試、網路中間人滲透測試、作業系統沙箱逃逸測試或正式第三方稽核。npm advisory 狀態會隨時間變動；依賴檢查結果以 2026-12-17 的 registry 資料為準。測試通過不能排除未覆蓋的執行期弱點。
