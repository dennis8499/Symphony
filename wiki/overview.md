---
title: "Symphony GitLab 擴充套件"
type: "overview"
summary: "在 Windows 的 VS Code 由使用者選取 GitLab MR、固定審查版本，並啟動可恢復的本機背景審查。"
tags: ["overview", "vscode-extension", "gitlab"]
notebooklm_group: "business-core"
notebooklm_role: "business"
notebooklm_terms: ["合併請求", "Merge Review", "Release Review", "本機審查報告"]
derived_from: ["[[vscode-extension-review-architecture]]"]
sources: ["vscode-extension/README.md", "vscode-extension/package.json", "vscode-extension/src/extension.ts", "vscode-extension/src/jobs.ts", "vscode-extension/src/reviewer.ts"]
source_digest: "sha256:bfe29196270594fdadb8774c7ed166ee4327ab326c439a99289a899bb87297dc"
last_updated: "2026-11-26"
status: "active"
---

# Symphony GitLab 擴充套件

<!-- codebase-wiki:managed:start -->

## 業務目的與範圍

Symphony GitLab 讓使用者在 VS Code 側欄查看開啟中的 MR，選擇 Merge 或 Release Review。擴充套件固定選取的審查版本，在背景處理，並讓使用者開啟通過原生收據驗證的本機報告。本頁的來源範圍為工作區內的 `vscode-extension/`。`vscode-extension/README.md:1`、`vscode-extension/src/extension.ts:106`、`vscode-extension/src/jobs.ts:217`

## 業務角色

使用者提供 GitLab 專案、讀取用 Token 及本機審查工具，再從 MR 清單手動啟動任務。使用者可處理報告的人工確認與 Release Checklist，並在 GitLab 介面完成留言、核准或合併。`vscode-extension/README.md:5`、`vscode-extension/src/reviewer.ts:367`、`vscode-extension/src/reviewer.ts:417`、`vscode-extension/src/reviewer.ts:488`

## 業務能力地圖

| 能力 | 行為 | 模組 |
| --- | --- | --- |
| 連線與瀏覽 MR | 設定 HTTPS GitLab 專案、以 SecretStorage 保存 Token、查詢開啟中的 MR。 | [[vscode-extension-sidebar]]、[[vscode-extension-gitlab]] |
| 啟動固定版本審查 | 使用選取時的目標分支 tip 和 MR head，下載後重驗 SHA，再準備指定的 Reviewer 與 Codex 回合。 | [[vscode-extension-gitlab]]、[[vscode-extension-reviewer]]、[[vscode-extension-app-server]] |
| 查看、停止與續跑 | 每個工作區一次執行一筆審查。符合條件的中斷或受阻任務可沿用原請求續跑。 | [[vscode-extension-queue]] |
| 開啟報告 | 重新驗證固定版本、路徑、請求與收據。已發布報告依原生完整性顯示完成或有待確認項目。 | [[vscode-extension-reviewer]]、[[vscode-extension-queue]] |

主要證據見 `vscode-extension/src/extension.ts:140`、`vscode-extension/src/extension.ts:162`、`vscode-extension/src/gitlab.ts:318`、`vscode-extension/src/gitlab.ts:349`、`vscode-extension/src/jobs.ts:174`、`vscode-extension/src/jobs.ts:229`、`vscode-extension/src/reviewer.ts:435`。

## 系統脈絡

VS Code UI Host 透過 GitLab API 與 Git for Windows 讀取審查版本，WorkflowKit 與 Codex 在每筆任務的本機工作目錄處理固定證據。Windows 程序監護支援背景程序的關閉清理。元件依賴與資料流見 [[vscode-extension-review-architecture]]。`vscode-extension/package.json:7`、`vscode-extension/src/jobs.ts:255`、`vscode-extension/src/appServer.ts:34`

## 證據狀態與待確認事項

- 本次靜態攝入涵蓋 26 份安全文字檔。Scanner 另記錄 2 個 VSIX 二進位檔及 `node_modules/` 相依樹邊界。清單的來源路徑相對於 `vscode-extension/`，頁面對照指向工作區共用 Wiki。逐檔雜湊與排除理由見 [逐檔覆蓋清單](ingest-coverage.json)。
- GitLab 連線、Codex／Reviewer 實機執行、VSIX 封裝內容與測試執行結果仍待驗證。已讀測試來源所涵蓋的情境見 [[vscode-extension-review-architecture]]。

## 相關頁面

- [[vscode-extension-review-architecture]]
- [[symphony-gitlab-review-queue]]
- [[vscode-extension-process-supervision]]

<!-- codebase-wiki:managed:end -->

<!-- codebase-wiki:user-notes:start -->
## BA 補充註記

<!-- codebase-wiki:user-notes:end -->
