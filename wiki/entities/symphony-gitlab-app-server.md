---
title: "AppServer JSONL 用戶端"
type: "entity"
entity_type: "class"
parent_module: "vscode-extension-app-server"
summary: "配對 stdio 上的 RPC 請求與回覆、分派回合通知，並處理背景程序的核准要求與中斷。"
tags: ["vscode-extension", "codex", "jsonl"]
notebooklm_group: "function-vscode-extension-app-server"
notebooklm_role: "traceability"
sources: ["vscode-extension/src/appServer.ts"]
derived_from: []
source_digest: "sha256:3cbf7a64a21ba2445e4281f64de38508ec2bf049140a4c9b1b44bcd4d60eb7f3"
last_updated: "2026-11-26"
status: "active"
---

# AppServer JSONL 用戶端

> 配對 stdio 上的 RPC 請求與回覆、分派回合通知，並處理背景程序的核准要求與中斷。

## 所屬模組

[[vscode-extension-app-server]]

## 定義

`AppServer` 是擴充套件內部的 JSONL 用戶端。建構時以 stdio 啟動受監護的 Codex App Server。每次請求有遞增的整數識別碼。帶 `method` 的訊息會交付訂閱者，有識別碼的 server request 同時取得自動回覆。`vscode-extension/src/appServer.ts:122`、`vscode-extension/src/appServer.ts:185`

## 屬性 / 方法

### 屬性

| 名稱 | 型別 | 說明 |
| --- | --- | --- |
| `pending` | `Map<number, PendingRequest>` | 保存每筆等待回覆的計時器與完成回呼。 |
| `listeners` | `Set<(message: JsonObject) => void>` | 分派通知及傳輸關閉事件。 |
| `endError` | `Error?` | 記錄首次傳輸錯誤，並終止等待中的 RPC。 |

證據見 `vscode-extension/src/appServer.ts:116`、`vscode-extension/src/appServer.ts:122`、`vscode-extension/src/appServer.ts:156`。

### 方法

| 方法 | 參數 | 回傳 | 說明 |
| --- | --- | --- | --- |
| `initialize()` | 無 | `Promise<void>` | 握手後檢查 Windows sandbox 與帳號狀態。 |
| `request()` | method、params、timeout | `Promise<JsonObject>` | 以識別碼配對回覆，走逾時或錯誤分支時拒絕 Promise。 |
| `subscribe()` | listener | 取消訂閱函式 | 讓回合程序監看指定 thread 的通知。 |
| `close()` | 無 | `Promise<void>` | 關閉 stdin，兩秒後嘗試終止仍未退出的監護程序。 |

證據見 `vscode-extension/src/appServer.ts:228`、`vscode-extension/src/appServer.ts:241`、`vscode-extension/src/appServer.ts:246`、`vscode-extension/src/appServer.ts:255`。

## 使用場景

使用者設定工具時，`validateCodex()` 只握手與檢查。執行審查時，`runCodex()` 還會驗證 Skill 和啟動 thread。背景回合直接拒絕命令與檔案異動的核准，權限請求回覆空權限。遇到需額外輸入或權限的 server request，回合完成時可標示受阻。`vscode-extension/src/appServer.ts:206`、`vscode-extension/src/appServer.ts:344`、`vscode-extension/src/appServer.ts:405`、`vscode-extension/src/appServer.ts:413`

## 相關頁面

- [[symphony-gitlab-codex-cli]]
- [[vscode-extension-process-supervision]]
