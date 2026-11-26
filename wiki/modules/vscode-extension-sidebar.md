---
title: "VS Code 側欄與命令入口"
type: "module"
summary: "註冊 MR 與審查任務視圖，管理 GitLab 連線和本機工具設定，並將操作交給審查佇列。"
tags: ["vscode-extension", "vscode", "gitlab"]
notebooklm_group: "function-vscode-extension-sidebar"
notebooklm_role: "traceability"
sources: ["vscode-extension/src/extension.ts", "vscode-extension/package.json", "vscode-extension/README.md"]
derived_from: []
source_digest: "sha256:4efb0835ca524864e5d1cbb8799490a7e3da67bfcc93f365be7a833bb0318aad"
last_updated: "2026-11-26"
status: "active"
---

# VS Code 側欄與命令入口

> 註冊 MR 與審查任務視圖，管理 GitLab 連線和本機工具設定，並將操作交給審查佇列。

## 職責

- 在活動列提供「合併請求」與「審查任務」，於 `activate()` 建立 [[symphony-gitlab-sidebar]]，並於 `deactivate()` 關閉載入與佇列。`vscode-extension/package.json:33`、`vscode-extension/src/extension.ts:79`、`vscode-extension/src/extension.ts:354`
- 背景操作要求 Windows、受信任工作區及本機檔案 URI。連線描述與 secret key 保存在 `workspaceState`，Token 保存在 SecretStorage，工具設定保存在 `globalState`。`vscode-extension/src/extension.ts:136`、`vscode-extension/src/extension.ts:150`、`vscode-extension/src/extension.ts:162`、`vscode-extension/src/extension.ts:197`
- 只對目前連線及清單中的 MR 進行操作。清單重讀時取消前一次請求，追加頁面時依 IID 去重。`vscode-extension/src/extension.ts:231`、`vscode-extension/src/extension.ts:325`

## 核心檔案

| 檔案 | 用途 |
| --- | --- |
| `vscode-extension/package.json` | 宣告 VS Code UI 擴充套件、視圖、命令、選單與工作區能力。 |
| `vscode-extension/src/extension.ts` | 管理命令、狀態儲存、VS Code 樹狀檢視與懶載入佇列。 |
| `vscode-extension/README.md` | 說明 Windows 開發入口、GitLab 連線、工具選擇與任務恢復操作。 |

## 主要類別 / 函式

- `configure()` 驗證 GitLab 連線後才寫入新 secret。工作區狀態更新失敗時移除新 secret，成功後移除舊 secret。`vscode-extension/src/extension.ts:162`
- `configureTools()` 從工作區或上層探查已安裝的 WorkflowKit，並讓使用者確認 Python 和 Codex 執行檔。Git、WorkflowKit 與 Codex 都通過檢查後才儲存設定。`vscode-extension/src/extension.ts:197`
- `getQueue()` 在工作區儲存根目錄初始化佇列，以全域擴充套件儲存目錄下的 `r/` 給 Reviewer 放置 runtime。`vscode-extension/src/extension.ts:307`
- `start()` 識別目前選取的 MR，依選單傳入 Merge 或 Release Reviewer。 `openReport()` 取得重新驗證的報告後，才在 VS Code 開啟 Markdown。`vscode-extension/src/extension.ts:106`、`vscode-extension/src/extension.ts:325`、`vscode-extension/src/extension.ts:347`

## 相依關係

- **依賴**　[[symphony-gitlab-vscode-api]] 提供 VS Code Host API。[[vscode-extension-gitlab]] 提供連線與 MR 資料。[[vscode-extension-reviewer]] 和 [[vscode-extension-app-server]] 提供工具檢查，[[vscode-extension-queue]] 執行任務。
- **被依賴**　VS Code Host 經 `package.json` 的 `main` 載入 `out/extension.js`，呼叫擴充套件的 `activate()`／`deactivate()`。`vscode-extension/package.json:7`、`vscode-extension/src/extension.ts:363`

## 對外介面

命令命名空間為 `symphonyGitLab.*`。清單操作包含啟動檢查、設定連線與工具、重新整理、顯示下一頁及開啟 MR。審查操作包含兩種 Reviewer 的啟動、取消、續跑、重新讀取任務與開啟報告。`vscode-extension/package.json:16`、`vscode-extension/src/extension.ts:106`、`vscode-extension/src/extension.ts:265`、`vscode-extension/src/extension.ts:363`

## 相關頁面

- [[vscode-extension-review-architecture]]
- [[overview]]
