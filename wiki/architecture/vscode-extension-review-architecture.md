---
title: "Symphony GitLab 審查架構"
type: "architecture"
summary: "VS Code 側欄串接 GitLab 版本擷取、工作區佇列、WorkflowKit Reviewer 及本機 Codex 回合。"
tags: ["architecture", "vscode-extension", "review"]
notebooklm_group: "architecture"
notebooklm_role: "traceability"
derived_from: ["[[vscode-extension-sidebar]]", "[[vscode-extension-queue]]", "[[vscode-extension-gitlab]]", "[[vscode-extension-reviewer]]", "[[vscode-extension-app-server]]"]
sources: ["vscode-extension/src/extension.ts", "vscode-extension/src/jobs.ts", "vscode-extension/src/gitlab.ts", "vscode-extension/src/reviewer.ts", "vscode-extension/src/appServer.ts"]
source_digest: "sha256:cff9b4539a2c5b22933e490ea3f803f3ce447f4bd2c5445692c7e9428892a1cc"
last_updated: "2026-11-26"
status: "active"
---

# Symphony GitLab 審查架構

## Overview

擴充套件將使用者選定的 MR 轉為本機固定版本的審查請求。GitLab 負責提供 MR 與 Git 物件，VS Code 管理工作區任務，WorkflowKit 產出可重驗的本機 Markdown 報告。`vscode-extension/src/extension.ts:325`、`vscode-extension/src/jobs.ts:255`、`vscode-extension/src/reviewer.ts:451`

## Components

箭頭表示目前 TypeScript import，以及程序監護所載入的 C# 資源。`vscode-extension/src/extension.ts:4`、`vscode-extension/src/jobs.ts:6`、`vscode-extension/src/gitlab.ts:5`、`vscode-extension/src/reviewer.ts:6`、`vscode-extension/src/appServer.ts:34`

```mermaid
flowchart LR
    Sidebar["VS Code 側欄"] --> Queue["ReviewQueue"]
    Sidebar --> GitLab["GitLab API 與 Git"]
    Sidebar --> Reviewer["WorkflowKit Reviewer"]
    Sidebar --> AppServer["Codex App Server 與程序監護"]
    Queue --> GitLab
    Queue --> Reviewer
    Queue --> AppServer
    GitLab --> AppServer
    Reviewer --> AppServer
    AppServer --> Windows["Windows Job Object"]
```

| 元件 | 主要資料與責任 |
| --- | --- |
| [[vscode-extension-sidebar]] | VS Code 的兩個視圖、連線描述、SecretStorage 中的 Token、全域工具設定。 |
| [[vscode-extension-gitlab]] | 讀取 MR 與目標分支，比對 Git API、預期 SHA 及本機 ref。 |
| [[vscode-extension-queue]] | `jobs.json`、快照、原生綁定、模型選擇與側欄狀態。 |
| [[vscode-extension-reviewer]] | 依固定請求啟動原生審查及驗證報告收據。 |
| [[vscode-extension-app-server]] | CLI readiness、Skill 驗證、背景回合及共用程序監護。 |

## Data Flow

1. 使用者在合併請求列選擇 Merge 或 Release Review。側欄確認目前清單及工具設定後，將 MR 交給佇列。`vscode-extension/src/extension.ts:106`、`vscode-extension/src/extension.ts:325`
2. 佇列記錄任務並擷取選取時的快照。排到任務後，在工作區儲存的 `runs/<job-id>/repo` 建立隔離 Repo。GitLab 模組擷取目標分支及 MR head，再比對本機 SHA 和當前 API 資料。`vscode-extension/src/jobs.ts:137`、`vscode-extension/src/jobs.ts:243`、`vscode-extension/src/gitlab.ts:377`、`vscode-extension/src/gitlab.ts:435`
3. Reviewer 模組保存請求與 SHA-256，預檢所選工具、Repo 和 runtime，啟動後核對原生擷取中的固定提交。側欄提供的 runtime 位於全域擴充套件儲存的 `r/<job-id>`，runner 使用相鄰的 `-workflow-kit` 目錄。`vscode-extension/src/extension.ts:307`、`vscode-extension/src/jobs.ts:261`、`vscode-extension/src/reviewer.ts:236`、`vscode-extension/src/reviewer.ts:326`
4. Codex App Server 在固定 Repo 工作目錄執行已驗證的 Skill。原生審查結果決定側欄是否可開啟本機報告，完成度取自原生 `review_outcome`。Release 報告保留可編輯 Checklist，Merge 收據支援人工確認區段。`vscode-extension/src/jobs.ts:224`、`vscode-extension/src/jobs.ts:289`、`vscode-extension/src/reviewer.ts:367`、`vscode-extension/src/reviewer.ts:417`、`vscode-extension/src/appServer.ts:413`

## Deployment

- Manifest 宣告 `symphony-local.symphony-gitlab` 版本 0.1.0、`engines.vscode: ^1.100.0`、UI host 與 `out/extension.js` 入口。本機審查要求 Windows、受信任的本機工作區、Git for Windows、已安裝 WorkflowKit、Python 與已登入的原生 Codex CLI。`vscode-extension/package.json:1`、`vscode-extension/src/extension.ts:140`、`vscode-extension/README.md:13`
- F5 的 `extensionHost` launch 先跑 TypeScript 編譯。開發依賴鎖定 TypeScript 5.9.3，`tsconfig.json` 將 `src/**/*.ts` 輸出為 ES2022 CommonJS 和 source maps；`.gitignore` 將 `out/` 與 `node_modules/` 列為忽略路徑。`vscode-extension/.vscode/launch.json:4`、`vscode-extension/.vscode/tasks.json:4`、`vscode-extension/package-lock.json:36`、`vscode-extension/tsconfig.json:2`、`vscode-extension/.gitignore:1`
- 盤點中的 5 組 JavaScript 與 source map 對應 `src/` 下的 `extension`、`appServer`、`gitlab`、`jobs`、`reviewer`。例如 `out/extension.js` 的匯出為 `activate` 與 `deactivate`，配對的 source map 指向 `src/extension.ts`。各組檔案及雜湊見 [逐檔覆蓋清單](../ingest-coverage.json)。`vscode-extension/out/extension.js:1`、`vscode-extension/out/extension.js.map:1`
- `package.json` 的測試腳本先編譯，再由 `node --test` 執行。測試來源以替身核對 Git/TLS、佇列恢復與原生收據。此處記錄其斷言與 fixture，執行結果需另行驗證。`vscode-extension/package.json:81`、`vscode-extension/test/gitlab.test.cjs:36`、`vscode-extension/test/queue.test.cjs:26`、`vscode-extension/test/reviewer.test.cjs:19`

## Gaps

- 實際 VS Code Host、GitLab 站台與其憑證、Codex App Server 及安裝中的 Reviewer 整合仍待實機驗證。README 將 GitLab CE 16.11.10 列為本機使用條件。`vscode-extension/README.md:13`
- 兩個 VSIX 是 scanner 排除的二進位檔，封裝內容待驗證。已檢視現有 CommonJS 的入口、匯出與 source map 對應，完整語意一致性仍待重新建置驗證。

## Related Pages

- [[overview]]
- [[vscode-extension-process-supervision]]
- [[symphony-gitlab-vscode-api]]、[[symphony-gitlab-git-for-windows]]、[[symphony-gitlab-codex-cli]]
