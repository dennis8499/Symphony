---
title: "ReviewQueue 與持久化 ReviewJob"
type: "entity"
entity_type: "class"
parent_module: "vscode-extension-queue"
summary: "管理工作區的排他審查租約、單一執行槽，以及可恢復的 ReviewJob 紀錄。"
tags: ["vscode-extension", "review-queue", "storage"]
notebooklm_group: "function-vscode-extension-queue"
notebooklm_role: "traceability"
sources: ["vscode-extension/src/jobs.ts", "vscode-extension/src/extension.ts", "vscode-extension/test/queue.test.cjs", "vscode-extension/src/reviewer.ts"]
derived_from: []
source_digest: "sha256:503f98059c48558012321af7caefcf53aca041850632736db283af6a8d6f2c0b"
last_updated: "2026-11-26"
status: "active"
---

# ReviewQueue 與持久化 ReviewJob

> 管理工作區的排他審查租約、單一執行槽，以及可恢復的 ReviewJob 紀錄。

## 所屬模組

[[vscode-extension-queue]]

## 定義

`ReviewQueue` 以 `storageUri` 為根目錄，先取得排他租約，再讀取版本為 1 的 `jobs.json`。保存時依序寫入新的暫存檔，再以重新命名置換 `jobs.json`，成功後通知側欄。`vscode-extension/src/extension.ts:307`、`vscode-extension/src/jobs.ts:44`、`vscode-extension/src/jobs.ts:75`、`vscode-extension/src/jobs.ts:121`

## 屬性 / 方法

### 屬性

| 名稱 | 型別 | 說明 |
| --- | --- | --- |
| `jobs` | `ReviewJob[]` | 任務清單，`list()` 以由新到舊順序回傳。 |
| `pending`／`active` | 快照工作對照表／個別執行工作 | 記錄快照擷取與正在執行的審查，皆以 AbortController 管理中止。 |
| `ReviewJob.snapshot`／`binding` | `Snapshot?`／`Binding?` | 分別記錄點選時選定的版本，及原生審查的請求、Repo、固定提交與路徑。 |
| `ReviewJob.model`／`effort` | `string?`／`string?` | 保存已選定的模型與思考強度，供同一請求續跑。 |
| `ReviewJob.state`／`detail`／`reportPath` | `JobState`／`string?`／`string?` | 表示 UI 狀態、訊息及通過驗證的報告路徑。 |

證據見 `vscode-extension/src/jobs.ts:16`、`vscode-extension/src/jobs.ts:59`、`vscode-extension/src/jobs.ts:109`、`vscode-extension/src/jobs.ts:229`、`vscode-extension/src/jobs.ts:289`，及 `vscode-extension/src/reviewer.ts:10`。

### 方法

| 方法 | 參數 | 回傳 | 說明 |
| --- | --- | --- | --- |
| `enqueue()` | connection、MR、Reviewer、環境 | `Promise<void>` | 保存任務並發起快照擷取，之後交給佇列。 |
| `resume()` | job ID、選用的 Codex 路徑 | `Promise<void>` | 先查原生結果，仍可續跑才按原綁定重入佇列。 |
| `cancel()` | job ID | `Promise<void>` | 依任務是否在執行中，中止工作或標記取消。 |
| `openReport()` | job ID | `Promise<string \| undefined>` | 每次讀取原生結果，僅回傳已驗證的發布路徑。 |
| `shutdown()` | 無 | `Promise<void>` | 中止快照與執行工作，等待持久化，再釋放租約。 |

證據見 `vscode-extension/src/jobs.ts:137`、`vscode-extension/src/jobs.ts:174`、`vscode-extension/src/jobs.ts:198`、`vscode-extension/src/jobs.ts:217`、`vscode-extension/src/jobs.ts:344`。

## 使用場景

重啟時，原先進行中的任務先標為中斷，再核對已有綁定的原生結果。續跑會保留固定提交與既有模型選擇，並容許使用更新的 Codex 路徑。測試來源示範從中斷續跑至有待確認項目的報告。`vscode-extension/src/jobs.ts:92`、`vscode-extension/src/jobs.ts:174`、`vscode-extension/test/queue.test.cjs:342`

## 相關頁面

- [[vscode-extension-reviewer]]
- [[vscode-extension-sidebar]]
