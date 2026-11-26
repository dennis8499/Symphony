---
title: Wiki Index
type: index
sources: []
last_updated: 2026-11-26
tags: [index]
status: active
---

# Codebase Wiki — Index

> This index is maintained by the Wiki workflows. Query reads it before inspecting individual pages or raw sources.

<!-- codebase-wiki:index:start -->

## Overview

| 頁面 | 摘要 |
|------|------|
| [[overview]] | 在 Windows 的 VS Code 由使用者選取 GitLab MR、固定審查版本，並啟動可恢復的本機背景審查。 |

## Business Requirements

_（尚無頁面）_

## Business Processes

_（尚無頁面）_

## Business Rules

_（尚無頁面）_

## Architecture

| 頁面 | 摘要 |
|------|------|
| [[vscode-extension-review-architecture]] | VS Code 側欄串接 GitLab 版本擷取、工作區佇列、WorkflowKit Reviewer 及本機 Codex 回合。 |

## Modules

| 頁面 | 摘要 |
|------|------|
| [[vscode-extension-app-server]] | 驗證本機 Codex CLI，以 JSONL 執行固定 Skill 的背景回合，並管理 Windows 子程序的生命週期。 |
| [[vscode-extension-gitlab]] | 透過 GitLab API 讀取開啟中的 MR，下載固定提交後再核對同一組審查版本。 |
| [[vscode-extension-queue]] | 按點選順序執行工作區審查，保存固定請求和審查狀態，並在取消、重啟或續跑時核對原生結果。 |
| [[vscode-extension-reviewer]] | 把指定 Reviewer、固定 Repo 與分支寫入原生啟動請求，並用原始請求及收據驗證本機報告。 |
| [[vscode-extension-sidebar]] | 註冊 MR 與審查任務視圖，管理 GitLab 連線和本機工具設定，並將操作交給審查佇列。 |

## Entities

| 頁面 | 摘要 |
|------|------|
| [[symphony-gitlab-app-server]] | 配對 stdio 上的 RPC 請求與回覆、分派回合通知，並處理背景程序的核准要求與中斷。 |
| [[symphony-gitlab-review-queue]] | 管理工作區的排他審查租約、單一執行槽，以及可恢復的 ReviewJob 紀錄。 |
| [[symphony-gitlab-sidebar]] | 把 VS Code 命令、檢視事件與目前選取的 MR 或任務對接至工作區服務。 |

## Patterns

| 頁面 | 摘要 |
|------|------|
| [[vscode-extension-process-supervision]] | Codex App Server、Git fetch 與原生 Reviewer 共用 Windows Job Object 管理子程序樹的生命週期。 |

## Decisions

_（尚無頁面）_

## Dependencies

| 頁面 | 摘要 |
|------|------|
| [[symphony-gitlab-codex-cli]] | 使用通過版本、登入及 Windows sandbox 檢查的原生 codex.exe 提供背景審查回合。 |
| [[symphony-gitlab-git-for-windows]] | 用 Windows 原生 Git 驗證、下載並固定 MR 版本，依站台套用受限制的 TLS 設定。 |
| [[symphony-gitlab-vscode-api]] | 由 VS Code UI Host 提供命令、樹狀視圖、工作區信任、狀態儲存與 SecretStorage。 |

## Guides

_（尚無頁面）_

## Synthesis

_（尚無頁面）_

<!-- codebase-wiki:index:end -->
