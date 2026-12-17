# Symphony for GitLab 0.2.0 驗收紀錄

2026-12-17 在 Windows x64、VS Code 1.151.0、Git 2.56.1.windows.2、Node.js 24.21.0 與 Codex CLI 0.178.0 驗證。執行期使用本機 Git 與 Codex CLI。所有安裝測試均使用隔離設定檔。

## 交付檔

| 項目 | 結果 |
| --- | --- |
| 擴充功能 ID | `symphony-local.symphony-gitlab` |
| VSIX | `symphony-gitlab-0.2.0-1797482978248-209c987b.vsix` |
| 大小 | 455,715 位元組 |
| SHA-256 | `d3fa78261fa385d54be0c5f9dda9e388ec3ba3822a4640d8bf63c86857ed8634` |
| 建置輸入摘要 | `877ec55b7e94bdb8dad8a0e61c73d4bff3a82b44fdac04881a45acb415680d79` |

核對了壓縮檔中的 38 個項目，包含 26 個編譯後的 JS 模組、5 個介面資源、工作指引、說明、授權和套件資訊。未發現額外的原始碼、測試資料、使用者目錄絕對路徑或外部桌面專案參照。重新封裝會產生新檔名與摘要。

## 測試與覆蓋範圍

| 指令 | 驗證內容 |
| --- | --- |
| `npm run verify` | 153 項測試全數通過，零跳過。另通過各組同步基準及 1,000、10,000 張 Issue 的核心效能測試。 |
| `npm run test:dashboard` | Chrome 測試儀表板、工作區設定及任務分頁。寬度 1024、320、240、640 像素，包含深色、高對比樣式和 200% 縮放。檢查橫向溢出、文字注入、分頁、設定、範本表單、鍵盤送出、串流更新與回覆。 |
| `npm run test:extension` | 在 VS Code Extension Host 驗證啟用、管理權、原生群組清單、HTTP 確認、工作區設定與任務分頁重用、UTF-16 LE 中文檔編輯及儲存、126 檔摘要捲動及過期確認攔截。 |
| `npm run test:codex:live` | 使用原生 CLI 與本機迴圈位址的模擬 Responses 服務，通過單回合、兩回合接續和本機 Skill 載入。另在 Codex 沙箱完成 PowerShell 中文寫檔。 |
| `npm run test:gitlab:container` | 使用拋棄式 GitLab CE 16.11.10 HTTPS 實例，驗證 Developer 與 Reporter 權限、子群組、標記、分支、接手修改、歷史快照、發布前零推送、一次建立一份草稿、核對、清理及重建。Codex 產生修改的步驟用固定測試資料。 |
| `npm run package`、`npm run test:vsix` | 比對來源及輸出雜湊，以獨立 VS Code 設定檔安裝指定 VSIX，驗證實際載入位置、版本、命令、設定、內建工作指引、Liquid 渲染及 CP950 往返。 |

另以兩個共用 Git 物件庫的 worktree 驗證分支與審查參照隔離。含忽略檔、掃描後另有變更的目錄均保留。使用測試帳號資料驗證 v2 原檔保留、不同工作區設定隔離、加密對話不可跨任務替換，以及並行工作的復原紀錄互不覆蓋。

## 驗證邊界

- 未連接正式 GitLab，也未使用付費模型。原生 CLI、GitLab 與 VS Code 的整合測試分開執行。企業 SSO、實際用量重置、組織管理政策、第三方 MCP 授權、Plugins、Apps 與子 Agent 仍視部署環境而定。
- 尚未使用螢幕閱讀器人工逐頁驗收。Chrome 的窄版、高對比和鍵盤測試只涵蓋測試指定的操作。
- 目前只在上述 Windows 組合執行桌面整合測試。未在最低相容版本 VS Code 1.100、macOS 或 Linux 逐一驗收。
- 測試採暫存目錄，未對現有工作區執行批次搬移、清理或刪除。外部編輯器或其他視窗的未儲存內容需要使用者另行確認。
