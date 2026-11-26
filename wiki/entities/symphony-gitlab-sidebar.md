---
title: "Sidebar 命令處理器"
type: "entity"
entity_type: "class"
parent_module: "vscode-extension-sidebar"
summary: "把 VS Code 命令、檢視事件與目前選取的 MR 或任務對接至工作區服務。"
tags: ["vscode-extension", "vscode", "command"]
notebooklm_group: "function-vscode-extension-sidebar"
notebooklm_role: "traceability"
sources: ["vscode-extension/src/extension.ts", "vscode-extension/package.json"]
derived_from: []
source_digest: "sha256:63399c2542cd871dc7823f444a234fc00f049a11ce769180dd8989f7c8c162b3"
last_updated: "2026-11-26"
status: "active"
---

# Sidebar 命令處理器

> 把 VS Code 命令、檢視事件與目前選取的 MR 或任務對接至工作區服務。

## 所屬模組

[[vscode-extension-sidebar]]

## 定義

`Sidebar` 綁定兩個 `TreeView` 和各自的資料變更事件。MR 檢視首次出現時讀取清單，審查檢視出現時載入佇列，授予工作區信任後更新可見內容。命令統一由 `command()` 註冊及顯示錯誤。`vscode-extension/src/extension.ts:65`、`vscode-extension/src/extension.ts:79`、`vscode-extension/src/extension.ts:126`

## 屬性 / 方法

### 屬性

| 名稱 | 型別 | 說明 |
| --- | --- | --- |
| `rows` | `MrRow[]` | 保存 MR 列與下一頁列。 |
| `listedConnection` | `Connection?` | 將目前清單繫於產生清單的帳號及專案。 |
| `queueInit` | `Promise<ReviewQueue>?` | 共用非同步初始化，失敗時清除以便重試。 |

證據見 `vscode-extension/src/extension.ts:18`、`vscode-extension/src/extension.ts:65`、`vscode-extension/src/extension.ts:231`、`vscode-extension/src/extension.ts:307`。

### 方法

| 方法 | 參數 | 回傳 | 說明 |
| --- | --- | --- | --- |
| `refresh()` | 頁碼 | `Promise<void>` | 重新讀取或追加 MR，只有目前 secret key 對應的結果可更新畫面。 |
| `currentMr()` | 選用的樹狀列 | `MergeRequest?` | 驗證連線相符，並要求列仍在當前清單。 |
| `jobItem()` | `ReviewJob` | `vscode.TreeItem` | 依報告、執行狀態與綁定填寫選單 context 和圖示。 |
| `shutdown()` | 無 | `Promise<void>` | 取消清單載入並等候佇列關閉。 |

證據見 `vscode-extension/src/extension.ts:231`、`vscode-extension/src/extension.ts:281`、`vscode-extension/src/extension.ts:325`、`vscode-extension/src/extension.ts:354`。

## 使用場景

MR 列提供 Merge、Release 與開啟 GitLab 頁面的選單。任務列依 `symphonyActiveReview`、`symphonyResumableReview`、`symphonyReport` 顯示取消、續跑或開啟報告。受阻及失敗列會在狀態旁顯示可用的錯誤詳情。`vscode-extension/package.json:62`、`vscode-extension/src/extension.ts:281`

## 相關頁面

- [[symphony-gitlab-review-queue]]
- [[symphony-gitlab-vscode-api]]
