---
title: "審查佇列與任務恢復"
type: "module"
summary: "按點選順序執行工作區審查，保存固定請求和審查狀態，並在取消、重啟或續跑時核對原生結果。"
tags: ["vscode-extension", "review-queue", "state"]
notebooklm_group: "function-vscode-extension-queue"
notebooklm_role: "traceability"
sources: ["vscode-extension/src/jobs.ts", "vscode-extension/src/extension.ts", "vscode-extension/test/queue.test.cjs", "vscode-extension/src/reviewer.ts"]
derived_from: []
source_digest: "sha256:503f98059c48558012321af7caefcf53aca041850632736db283af6a8d6f2c0b"
last_updated: "2026-11-26"
status: "active"
---

# 審查佇列與任務恢復

> 按點選順序執行工作區審查，保存固定請求和審查狀態，並在取消、重啟或續跑時核對原生結果。

## 職責

- 以工作區儲存路徑取得排他租約，保存 `jobs.json`。同一工作區的第一筆 `queued` 任務等到自己的快照就緒，再由唯一一個執行槽處理。`vscode-extension/src/jobs.ts:44`、`vscode-extension/src/jobs.ts:75`、`vscode-extension/src/jobs.ts:121`、`vscode-extension/src/jobs.ts:243`
- 依站台、專案 ID、帳號 ID、MR IID、Reviewer 種類，合併仍在排隊、準備、執行或取消中的相同任務。`vscode-extension/src/jobs.ts:33`、`vscode-extension/src/jobs.ts:36`、`vscode-extension/src/jobs.ts:133`
- 在開始與 Codex 回合結束後核對原生結果。報告通過驗證時，以 `reviewComplete` 取得 `completed` 或 `partial`。原生已確認的終態可以在啟動錯誤、取消、續跑或重啟時收斂為 `failed`／`cancelled`。`vscode-extension/src/jobs.ts:92`、`vscode-extension/src/jobs.ts:224`、`vscode-extension/src/jobs.ts:275`、`vscode-extension/src/jobs.ts:308`、`vscode-extension/src/jobs.ts:321`

## 核心檔案

| 檔案 | 用途 |
| --- | --- |
| `vscode-extension/src/jobs.ts` | 工作區租約、任務序列化、狀態機、執行與恢復。 |
| `vscode-extension/test/queue.test.cjs` | 涵蓋排隊順序、重複點選、重啟、取消競態與保留固定模型的續跑。 |

## 主要類別 / 函式

[[symphony-gitlab-review-queue]] 提供工作區的任務介面。每筆 `ReviewJob` 記錄連線描述、MR、工具設定、狀態，以及取得後的快照、綁定、模型與思考強度。Token 由 `tokenFor()` 回呼取得。`vscode-extension/src/jobs.ts:10`、`vscode-extension/src/jobs.ts:59`、`vscode-extension/src/jobs.ts:137`、`vscode-extension/src/extension.ts:150`

| 狀態 | 觸發條件 |
| --- | --- |
| `queued` | 點選後擷取快照並等待佇列。可續跑的舊任務會移到隊尾。 |
| `preparing`、`running` | 擷取 Git 或核對既有綁定後，啟動原生審查與 Codex 回合。 |
| `cancelling`、`cancelled` | 取消執行中任務會先中止訊號並查原生終態。尚未開始的排隊任務可直接標記取消。 |
| `completed`、`partial` | 原生報告通過驗證，完整性為真時標記完成。部分結果或缺少完整性值時顯示待確認。 |
| `blocked` | 快照、工具、版本、審查執行或報告驗證受阻。Codex 回合完成但缺原生報告時同樣受阻。 |
| `interrupted` | 關閉或回合中斷，或重啟發現未結束的工作且沒有已驗證的終態。 |
| `failed` | 原生結果確認失敗。 |

證據見 `vscode-extension/src/jobs.ts:16`、`vscode-extension/src/jobs.ts:92`、`vscode-extension/src/jobs.ts:152`、`vscode-extension/src/jobs.ts:174`、`vscode-extension/src/jobs.ts:198`、`vscode-extension/src/jobs.ts:229`、`vscode-extension/src/jobs.ts:255`、`vscode-extension/src/jobs.ts:321`，及 `vscode-extension/test/queue.test.cjs:214`、`vscode-extension/test/queue.test.cjs:235`、`vscode-extension/test/queue.test.cjs:342`、`vscode-extension/test/queue.test.cjs:408`。

## 相依關係

- **依賴**　[[vscode-extension-gitlab]] 準備固定 Repo，[[vscode-extension-reviewer]] 驗證原生狀態與報告，[[vscode-extension-app-server]] 執行模型回合。
- **被依賴**　[[vscode-extension-sidebar]] 轉送啟動、取消、續跑、讀取報告與關閉操作。

## 對外介面

`initialize()`、`list()`、`find()`、`enqueue()`、`cancel()`、`resume()`、`openReport()`、`shutdown()`。續跑僅選已有綁定的 `blocked`／`interrupted` 任務，先核對原生結果，再判斷是否可重排。續跑沿用原始 SHA、請求及已保存的模型設定，可改用已配置的新 Codex 執行檔。`vscode-extension/src/jobs.ts:174`、`vscode-extension/src/jobs.ts:217`、`vscode-extension/src/jobs.ts:261`、`vscode-extension/src/jobs.ts:289`、`vscode-extension/src/jobs.ts:344`

## 相關頁面

- [[vscode-extension-review-architecture]]
- [[overview]]
