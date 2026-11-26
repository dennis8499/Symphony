---
title: "GitLab 連線、MR 清單與版本擷取"
type: "module"
summary: "透過 GitLab API 讀取開啟中的 MR，下載固定提交後再核對同一組審查版本。"
tags: ["vscode-extension", "gitlab", "git"]
notebooklm_group: "function-vscode-extension-gitlab"
notebooklm_role: "traceability"
sources: ["vscode-extension/src/gitlab.ts", "vscode-extension/src/extension.ts", "vscode-extension/test/gitlab.test.cjs"]
derived_from: []
source_digest: "sha256:1fe64f5ddb3907b9cbb09bb2237febe0d9767f03f6c2b23a7b4b84b91a8a3ea5"
last_updated: "2026-11-26"
status: "active"
---

# GitLab 連線、MR 清單與版本擷取

> 透過 GitLab API 讀取開啟中的 MR，下載固定提交後再核對同一組審查版本。

## 職責

- 接受 HTTPS 站台及專案路徑或 ID，查詢帳號和專案以建立 `Connection`。API 請求以 15 秒為期限並拒絕轉址。`vscode-extension/src/gitlab.ts:210`、`vscode-extension/src/gitlab.ts:250`、`vscode-extension/src/gitlab.ts:287`
- 列出開啟中的 MR，依更新時間降冪、每頁 50 筆，並驗證 MR 網址的來源與站台子路徑。只有回應的 `x-next-page` 緊接當前頁時提供下一頁。`vscode-extension/src/gitlab.ts:318`
- 取回 MR 與目標分支目前的 SHA，交給佇列保存，並在實際擷取後核對 SHA、目標分支及來源專案。`vscode-extension/src/gitlab.ts:349`、`vscode-extension/src/gitlab.ts:435`、`vscode-extension/src/jobs.ts:152`

## 核心檔案

| 檔案 | 用途 |
| --- | --- |
| `vscode-extension/src/gitlab.ts` | 封裝 GitLab API、Git for Windows 與下載驗證。 |
| `vscode-extension/test/gitlab.test.cjs` | 以替身涵蓋 Git 版本限制、CA 設定、隔離的 fetch 參數及 TLS 診斷。 |

## 主要類別 / 函式

| 介面或函式 | 行為 | 來源 |
| --- | --- | --- |
| `connect()` | 使用 `/user` 與 `/projects/{project}` 回應，保存站台、專案 ID／路徑及帳號 ID。 | `vscode-extension/src/gitlab.ts:287` |
| `listMergeRequests()` | 讀取專案 MR 清單，將 IID、標題、分支與網址轉為 `MergeRequest`。 | `vscode-extension/src/gitlab.ts:318` |
| `readSnapshot()` | 要求 MR 開啟、IID 與目標專案吻合。head 取 `diff_refs.head_sha`，缺值時取 `sha`。base 取目標分支 API 的 `commit.id`。 | `vscode-extension/src/gitlab.ts:349` |
| `prepareRepository()` | 要求空目錄，重查帳號、專案與 clone URL，擷取目標分支和 MR head 至兩個本機 ref，核對後設定本機 HEAD 指向 `symphony-head`。 | `vscode-extension/src/gitlab.ts:367`、`vscode-extension/src/gitlab.ts:377` |

## 相依關係

- **依賴**　[[symphony-gitlab-git-for-windows]] 執行本機 Git。受監護的下載程序由 [[vscode-extension-app-server]] 啟動。
- **被依賴**　[[vscode-extension-sidebar]] 管理連線與清單。[[vscode-extension-queue]] 擷取並比對所選版本。

## 對外介面

API 路徑以 `/api/v4` 為基底。 `Snapshot` 含 base SHA、head SHA、目標分支與來源專案 ID。 `prepareRepository()` 回傳 `refs/heads/symphony-base` 與 `refs/heads/symphony-head`。若比對發現版本變更，呼叫端會收到要求重新整理 MR 的錯誤。`vscode-extension/src/gitlab.ts:22`、`vscode-extension/src/gitlab.ts:36`、`vscode-extension/src/gitlab.ts:250`、`vscode-extension/src/gitlab.ts:435`

## 相關頁面

- [[vscode-extension-review-architecture]]
- [[overview]]
