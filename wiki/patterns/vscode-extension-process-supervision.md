---
title: "Windows 子程序監護"
type: "pattern"
summary: "Codex App Server、Git fetch 與原生 Reviewer 共用 Windows Job Object 管理子程序樹的生命週期。"
tags: ["design-pattern", "vscode-extension", "windows"]
sources: ["vscode-extension/src/appServer.ts", "vscode-extension/src/gitlab.ts", "vscode-extension/src/reviewer.ts", "vscode-extension/resources/CodexProcess.cs"]
derived_from: []
source_digest: "sha256:341805d4d3ae6f427420ab2def00754b092467a9b8798c8fdd4ec4f0e0e912bf"
last_updated: "2026-11-26"
status: "active"
---

# Windows 子程序監護

> Codex App Server、Git fetch 與原生 Reviewer 共用 Windows Job Object 管理子程序樹的生命週期。

## 說明

三種可能長時間執行的本機程序透過同一套監護機制啟動。監護程序接收 Extension Host 的 PID，讓子程序與其衍生程序的生命週期繫於 VS Code Host。`vscode-extension/src/appServer.ts:33`、`vscode-extension/resources/CodexProcess.cs:198`

## 使用位置

| 位置 | 用途 |
| --- | --- |
| `vscode-extension/src/appServer.ts:132` | 啟動 Codex App Server，保留 stdio 進行 JSONL 傳輸。 |
| `vscode-extension/src/gitlab.ts:172` | 以受監護程序執行 Git fetch，依取消或逾時終止。 |
| `vscode-extension/src/reviewer.ts:89`、`vscode-extension/src/reviewer.ts:121` | 在 Windows 監護 Reviewer 的 `start`／`cancel`。 |

## 實作方式

`spawnSupervised()` 啟動非互動 PowerShell，載入 `CodexProcess.cs` 並轉交原生執行檔的獨立參數。C# 只將 stdin、stdout、stderr 的複製控制代碼列入繼承清單。建立程序時便將它加入設有 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 的 Windows Job Object。監護程序等待 host 或子程序其中一者退出，關閉 Job Object 後由 Windows 清理仍在其中的程序。`vscode-extension/src/appServer.ts:12`、`vscode-extension/src/appServer.ts:34`、`vscode-extension/resources/CodexProcess.cs:137`、`vscode-extension/resources/CodexProcess.cs:198`

## 優缺點

### 優點

- 以 Windows Job Object 統一處理 host 結束時的程序樹清理，並保留每個呼叫端自己的 stdio 及取消流程。`vscode-extension/resources/CodexProcess.cs:198`、`vscode-extension/src/gitlab.ts:172`、`vscode-extension/src/appServer.ts:255`

### 缺點

- 依賴 Windows PowerShell、C# 資源及 Windows 原生程序 API。監護啟動失敗時回傳固定錯誤，實際失敗原因需在本機辨識。`vscode-extension/src/appServer.ts:12`、`vscode-extension/src/appServer.ts:34`、`vscode-extension/src/appServer.ts:142`

## 相關頁面

- [[vscode-extension-app-server]]
- [[vscode-extension-review-architecture]]
