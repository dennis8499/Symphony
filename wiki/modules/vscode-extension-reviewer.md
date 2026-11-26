---
title: "WorkflowKit Reviewer 綁定與報告驗證"
type: "module"
summary: "把指定 Reviewer、固定 Repo 與分支寫入原生啟動請求，並用原始請求及收據驗證本機報告。"
tags: ["vscode-extension", "reviewer", "workflowkit"]
notebooklm_group: "function-vscode-extension-reviewer"
notebooklm_role: "traceability"
sources: ["vscode-extension/src/reviewer.ts", "vscode-extension/src/jobs.ts", "vscode-extension/test/reviewer.test.cjs"]
derived_from: []
source_digest: "sha256:053ef1797fbe972a69669fe6c3296e4fe8574b09af779988e90a2e58b7da0cd2"
last_updated: "2026-11-26"
status: "active"
---

# WorkflowKit Reviewer 綁定與報告驗證

> 把指定 Reviewer、固定 Repo 與分支寫入原生啟動請求，並用原始請求及收據驗證本機報告。

## 職責

- 驗證 WorkflowKit 安裝紀錄、runner、Reviewer 檔案雜湊、版本及所需 capabilities。Merge 要求支援 compact 草稿。Release 要求 `prepare_evidence`。兩者皆要求綁定預檢與唯讀檢查。`vscode-extension/src/reviewer.ts:146`、`vscode-extension/src/reviewer.ts:174`、`vscode-extension/src/reviewer.ts:213`
- 將 Repo、base/head refs、runtime 和已驗證的安裝資料寫入 `ReviewLaunchRequest/v1`，保存請求 SHA-256 及固定提交至 `Binding`，再依工具的預檢結果確認範圍。`vscode-extension/src/reviewer.ts:229`、`vscode-extension/src/reviewer.ts:236`
- 審查開始後比對原生擷取身分，開啟報告時重新比對固定請求、提交及本機收據。`vscode-extension/src/reviewer.ts:298`、`vscode-extension/src/reviewer.ts:326`、`vscode-extension/src/reviewer.ts:435`

## 核心檔案

| 檔案 | 用途 |
| --- | --- |
| `vscode-extension/src/reviewer.ts` | 安裝檢查、原生請求、狀態對接與本機報告驗證。 |
| `vscode-extension/test/reviewer.test.cjs` | 涵蓋人工區段可編輯性、固定 SHA、路徑／收據驗證、原生終態與參數保留。 |

## 主要類別 / 函式

- `bindReview()` 用 Merge 的 `compact` 與 `no_fetch: true` 或 Release 的 `v3` 產生請求，驗證 runtime 位於 Git Repo 外。既有請求路徑僅接受位元組相同的內容。`vscode-extension/src/reviewer.ts:236`
- `startReview()` 驗證原生階段為 `ready`、`reviewing` 或 `validating`，再檢查 Release 的 `fixed_identity` 或 Merge 的擷取 manifest、收據及固定提交。既有已發布任務會讀取其結果。`vscode-extension/src/reviewer.ts:326`、`vscode-extension/src/reviewer.ts:353`
- `readOutcome()` 先確認原生任務的 schema、請求 ID、runtime 及輸入。即時讀取會查原綁定的 `status`；歷史未終結階段可讀儲存狀態，`failed` 與 `cancelled` 仍須原綁定狀態證實。已發布報告由本機原始請求與收據驗證，可在安裝更新後獨立重驗。`vscode-extension/src/reviewer.ts:312`、`vscode-extension/src/reviewer.ts:435`、`vscode-extension/src/reviewer.ts:466`、`vscode-extension/test/reviewer.test.cjs:83`

### 報告與人工確認

| Reviewer | 驗證範圍 | 人工欄位與完整性 |
| --- | --- | --- |
| Merge | 固定版本表的 seed Repo、base/head SHA，及收據中的靜態本文雜湊。舊報告可依完整檔案雜湊驗證。 | 靜態收據格式容許編輯人工確認區塊。審查完整性取原生 `review_outcome`，舊收據可缺此值。 |
| Release | 固定身分與排除人工 Checklist 區塊後的靜態本文雜湊。 | Checklist 可編輯。審查完整性取符合 schema 的 `review_outcome`。 |

證據見 `vscode-extension/src/reviewer.ts:362`、`vscode-extension/src/reviewer.ts:367`、`vscode-extension/src/reviewer.ts:417`，以及 `vscode-extension/test/reviewer.test.cjs:83`、`vscode-extension/test/reviewer.test.cjs:106`、`vscode-extension/test/reviewer.test.cjs:120`。報告路徑須為固定 Repo 的 `review-reports/` 直接子檔，副檔名為 `.md`。`vscode-extension/src/reviewer.ts:451`

## 相依關係

- **依賴**　已安裝的 WorkflowKit、Python，以及 [[vscode-extension-app-server]] 的程序監護。
- **被依賴**　[[vscode-extension-sidebar]] 驗證工具安裝，[[vscode-extension-queue]] 綁定、啟動、查詢及取消任務。

## 對外介面

`validateInstallation()`、`bindReview()`、`startReview()`、`readOutcome()`、`cancelReview()` 與 `reviewerPrompt()`。Prompt 提供綁定的靜態審查操作，成果保存在本機，GitLab 留言、核准與合併由使用者在 GitLab 操作。`vscode-extension/src/reviewer.ts:213`、`vscode-extension/src/reviewer.ts:483`、`vscode-extension/src/reviewer.ts:488`

## 相關頁面

- [[symphony-gitlab-review-queue]]
- [[vscode-extension-review-architecture]]
- [[overview]]
