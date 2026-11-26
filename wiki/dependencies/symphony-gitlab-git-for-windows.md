---
title: "Git for Windows"
type: "dependency"
package_name: "Git for Windows"
version: ">=2.32"
summary: "用 Windows 原生 Git 驗證、下載並固定 MR 版本，依站台套用受限制的 TLS 設定。"
tags: ["dependency", "vscode-extension", "git", "tls"]
sources: ["vscode-extension/src/gitlab.ts", "vscode-extension/test/gitlab.test.cjs", "vscode-extension/README.md"]
derived_from: []
source_digest: "sha256:abb8411dc3ab56535abbe830d3ab3e906d4760b88da4b02a03bbb72c571ae579"
last_updated: "2026-11-26"
status: "active"
---

# Git for Windows

## Purpose

從 GitLab 將目標分支與 MR head 擷取到每筆任務的隔離 Repo。啟動取用 `PATH` 中的原生 `git.exe`，版本門檻為 2.32。`vscode-extension/src/gitlab.ts:70`、`vscode-extension/src/gitlab.ts:82`、`vscode-extension/src/gitlab.ts:377`

## Usage

工具設定先驗證 Git 版本。實際擷取時再次驗證版本及專案下載網址，僅允許 HTTPS，並停用重新導向、互動提示與 credential helper。程式擷取兩個固定 ref，再重新比對 API 與本機提交。`vscode-extension/src/extension.ts:217`、`vscode-extension/src/gitlab.ts:377`、`vscode-extension/src/gitlab.ts:395`、`vscode-extension/src/gitlab.ts:428`

## Configuration

Git 以站台 URL 查詢 SSL backend 與 CA 設定。無顯式 backend 時，有自訂 CA 檔案或目錄選 OpenSSL，否則選 Schannel。Schannel 預設使用 Windows 信任設定，明確啟用 `schannelUseSSLCAInfo` 時可帶 CA 檔案。下載程序強制驗證憑證。`vscode-extension/src/gitlab.ts:101`、`vscode-extension/src/gitlab.ts:128`、`vscode-extension/src/gitlab.ts:428`

## Risks

找不到或類型不符的 CA 路徑會在開始下載前阻擋。辨識出的驗證失敗會顯示 CA 設定提示，其他下載失敗回傳固定訊息。測試來源以替身驗證這些分支與輸出。`vscode-extension/src/gitlab.ts:117`、`vscode-extension/src/gitlab.ts:153`、`vscode-extension/src/gitlab.ts:172`、`vscode-extension/test/gitlab.test.cjs:175`、`vscode-extension/test/gitlab.test.cjs:219`、`vscode-extension/test/gitlab.test.cjs:229`

## Related Pages

- [[vscode-extension-gitlab]]
- [[vscode-extension-process-supervision]]
