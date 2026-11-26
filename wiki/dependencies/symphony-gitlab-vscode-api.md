---
title: "VS Code Extension API"
type: "dependency"
package_name: "vscode"
version: "^1.100.0"
summary: "由 VS Code UI Host 提供命令、樹狀視圖、工作區信任、狀態儲存與 SecretStorage。"
tags: ["dependency", "vscode-extension", "vscode"]
sources: ["vscode-extension/package.json", "vscode-extension/package-lock.json", "vscode-extension/src/extension.ts", "vscode-extension/.vscode/launch.json"]
derived_from: []
source_digest: "sha256:bf3244924ab11fb950a80295db1f252b580390e6b8cc9142eb0369273f238d95"
last_updated: "2026-11-26"
status: "active"
---

# VS Code Extension API

## Purpose

`extensionKind: ["ui"]` 宣告 UI 擴充套件。Host 載入 `out/extension.js`，由 `activate()` 註冊檢查命令並建立側欄。`vscode-extension/package.json:7`、`vscode-extension/src/extension.ts:363`

## Usage

`TreeView` 與 `EventEmitter` 顯示 MR 與任務。工作區狀態保存連線描述，全域狀態保存工具位置，SecretStorage 保存 GitLab Access Token。`vscode-extension/src/extension.ts:65`、`vscode-extension/src/extension.ts:136`、`vscode-extension/src/extension.ts:150`、`vscode-extension/src/extension.ts:181`、`vscode-extension/src/extension.ts:223`

## Configuration

Manifest 的 VS Code engine 是 `^1.100.0`，npm 鎖定的開發型別為 `@types/vscode` 1.100.0。開發時由 `extensionHost` launch 組態先編譯再啟動。`vscode-extension/package.json:7`、`vscode-extension/package.json:85`、`vscode-extension/package-lock.json:29`、`vscode-extension/.vscode/launch.json:4`

## Risks

Manifest 宣告 virtual workspace 不支援，未信任工作區為 limited。啟動背景審查仍經 Windows、工作區信任與本機儲存檢查，視圖會顯示相關錯誤。`vscode-extension/package.json:12`、`vscode-extension/src/extension.ts:140`、`vscode-extension/src/extension.ts:300`

## Related Pages

- [[vscode-extension-sidebar]]
- [[symphony-gitlab-sidebar]]
