---
title: "Codex CLI 與 App Server"
type: "dependency"
package_name: "codex-cli"
version: ">=0.170.0"
summary: "使用通過版本、登入及 Windows sandbox 檢查的原生 codex.exe 提供背景審查回合。"
tags: ["dependency", "vscode-extension", "codex"]
sources: ["vscode-extension/src/appServer.ts", "vscode-extension/src/extension.ts", "vscode-extension/README.md"]
derived_from: []
source_digest: "sha256:47fe67bbb5e30e8c361d3feebd221865264fd635c5be3c18c0e9b9b960390cfe"
last_updated: "2026-11-26"
status: "active"
---

# Codex CLI 與 App Server

## Purpose

擴充套件以原生 Codex CLI 的 App Server 執行已安裝的 Merge 或 Release Skill。`vscode-extension/README.md:13`、`vscode-extension/src/appServer.ts:132`、`vscode-extension/src/appServer.ts:413`

## Usage

設定時選擇 `codex.exe` 並完成登入、Windows sandbox 與 App Server 握手檢查。審查時用固定的 Skill 及模型啟動回合。`vscode-extension/src/extension.ts:197`、`vscode-extension/src/appServer.ts:246`、`vscode-extension/src/appServer.ts:405`、`vscode-extension/src/appServer.ts:429`

## Configuration

擴充套件驗證絕對路徑與實體 `.exe`，接受程式所辨識的 `0.170.0` 以上版本，並拒絕 `0.170.0` 的連字號預覽版本。工具設定由 VS Code `globalState` 保存。`vscode-extension/src/appServer.ts:94`、`vscode-extension/src/appServer.ts:105`、`vscode-extension/src/extension.ts:213`

## Risks

CLI 版本、登入、Windows sandbox 或已安裝 Skill 任一檢查不通過都可阻擋任務。續跑會檢查目前 CLI 是否載入已保存的模型。`vscode-extension/src/appServer.ts:105`、`vscode-extension/src/appServer.ts:246`、`vscode-extension/src/appServer.ts:265`、`vscode-extension/src/appServer.ts:438`、`vscode-extension/src/jobs.ts:174`

## Related Pages

- [[vscode-extension-app-server]]
- [[symphony-gitlab-app-server]]
