---
title: "Codex App Server 與程序監護"
type: "module"
summary: "驗證本機 Codex CLI，以 JSONL 執行固定 Skill 的背景回合，並管理 Windows 子程序的生命週期。"
tags: ["vscode-extension", "codex", "windows"]
notebooklm_group: "function-vscode-extension-app-server"
notebooklm_role: "traceability"
sources: ["vscode-extension/src/appServer.ts", "vscode-extension/resources/CodexProcess.cs", "vscode-extension/src/jobs.ts"]
derived_from: []
source_digest: "sha256:5bdd6ef05f5cbed0b763cb0696de4b73b4983ee347bb842a9c32e8e100236d72"
last_updated: "2026-11-26"
status: "active"
---

# Codex App Server 與程序監護

> 驗證本機 Codex CLI，以 JSONL 執行固定 Skill 的背景回合，並管理 Windows 子程序的生命週期。

## 職責

- 驗證絕對路徑指向原生 `codex.exe`，檢查 CLI 版本、App Server 初始化、Windows sandbox readiness 與登入狀態。`vscode-extension/src/appServer.ts:94`、`vscode-extension/src/appServer.ts:246`、`vscode-extension/src/appServer.ts:405`
- 在已固定的 Repo 工作目錄，用指定 Skill 啟動暫用 thread，回報模型、思考強度、執行活動與回合結果。首次選定的模型與思考強度由佇列寫入任務。`vscode-extension/src/appServer.ts:413`、`vscode-extension/src/jobs.ts:289`
- 提供 Git fetch、Reviewer 的 Windows `start`／`cancel` 與 Codex 共用的程序監護。`vscode-extension/src/appServer.ts:34`、`vscode-extension/src/gitlab.ts:172`、`vscode-extension/src/reviewer.ts:89`、`vscode-extension/src/reviewer.ts:121`

## 核心檔案

| 檔案 | 用途 |
| --- | --- |
| `vscode-extension/src/appServer.ts` | 驗證 CLI、管理 stdio JSONL、檢查 Skill 並執行 review turn。 |
| `vscode-extension/resources/CodexProcess.cs` | 透過 Windows Job Object 管理受監護的程序樹。 |

## 主要類別 / 函式

- `AppServer` 按 RPC 識別碼配對回覆，將通知交給訂閱者。預設請求期限為 30 秒。無法解析或超長的輸出會中斷傳輸。`vscode-extension/src/appServer.ts:6`、`vscode-extension/src/appServer.ts:122`、`vscode-extension/src/appServer.ts:156`、`vscode-extension/src/appServer.ts:228`
- `verifySkill()` 重新列舉 Skill，驗證名稱、啟用狀態與實體 `SKILL.md` 路徑。若已指定模型，`runCodex()` 要求實際啟動的模型與存檔一致。`vscode-extension/src/appServer.ts:265`、`vscode-extension/src/appServer.ts:429`
- `runTurn()` 依 thread／turn 識別碼接收通知。回合閒置上限為 15 分鐘，收到取消訊號後嘗試 `turn/interrupt`，等待上限為 5 秒。`vscode-extension/src/appServer.ts:6`、`vscode-extension/src/appServer.ts:315`
- `localConfig()` 停用既有 MCP 伺服器與 web search。回合採 `workspaceWrite`，列入 Reviewer 與 runner runtime 作為額外可寫根目錄，並停用 sandbox 的網路存取和互動核准。`vscode-extension/src/appServer.ts:279`、`vscode-extension/src/appServer.ts:378`、`vscode-extension/src/jobs.ts:289`

## 相依關係

- **依賴**　[[symphony-gitlab-codex-cli]]、Node.js 內建程序與檔案 API、[[vscode-extension-process-supervision]]。
- **被依賴**　[[vscode-extension-gitlab]]、[[vscode-extension-reviewer]] 使用程序監護。[[vscode-extension-queue]] 執行回合，[[vscode-extension-sidebar]] 驗證 Codex 環境。

## 對外介面

`validateCodex()` 執行本機啟動檢查。 `runCodex()` 回傳 `completed`、`interrupted`、`failed` 或 `blocked`，並附可取得的模型、思考強度與訊息。 `spawnSupervised()` 提供三條 stdio 管線。`vscode-extension/src/appServer.ts:34`、`vscode-extension/src/appServer.ts:51`、`vscode-extension/src/appServer.ts:405`

## 相關頁面

- [[symphony-gitlab-app-server]]
- [[vscode-extension-review-architecture]]
- [[overview]]
