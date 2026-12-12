---
name: vscode-extension-architecture
description: 規劃 VS Code Extensions 的原生 UI 與 Webview 分工、多根工作區/Repo 選擇、命令/狀態列、Agent Session 與 GitLab/Codex UI。適用於新增介面或架構審查。
---

# Extension UI 架構與工作區

## UI 選型規則

| 需求 | 首選 | 不推薦 |
| --- | --- | --- |
| Repo/Workspace/Task 階層 | `TreeDataProvider` + `registerTreeDataProvider` | 全部自行繪製 HTML tree |
| 選擇 Repo/Session/Mode | `showQuickPick` | 大型自訂 modal wizard |
| 一個簡單字串 | `showInputBox` | 為一欄建立 Webview |
| 啟動、取消、刷新 | `commands.registerCommand` + `contributes.commands` / view toolbar | 以 Tree Item click 假裝 Command |
| 進度與狀態 | `withProgress`、Status Bar、Tree Item badges/description | 不斷跳 notification |
| Rich chat, markdown, code diff, dashboard | Webview View / Webview Panel（必要時） | 在一個小 Sidebar 裡塞完整 IDE |

## 多 Repo / 多工作區

- 使用 `vscode.workspace.workspaceFolders` 作為工作區入口；每個 Folder 是明確 ID（URI + workspace key），不是當前 CWD。
- 決定 Repo 時須展示已選的 Workspace、Repo 與分支；執行任務前明確綁定 repository/working directory。
- 單一工作區可含多 Repo；若需要掃描 Git，優先 VS Code `vscode.git` 擴充 API 或可驗證的 git root 掃描。勿假定每個 workspace folder 就是 Git Repo。
- 監聽工作區新增/移除事件；移除 Workspace 後使相關 Session UI 顯示 inaccessible，而不是偷偷切到另一個 Repo。
- Agent Session 的 UI identity 建議包含 connectionId、workspaceFolderUri、repoRootUri、sessionId；不要把不可信的 path 直接拼 shell 命令。

## Codex App Server / GitLab CE UI（尚未接真實服務時）

- 將連線與狀態分成 Extension Host service（受信任、儲存 Secrets）與 Webview presentation（無秘密）。
- 建議 `RepoTreeProvider`、`SessionTreeProvider`、`ChatWebviewProvider`、`ApprovalService`、`ConnectionService` 分工。
- Approval UI 顯示 repo、command/action、風險、作用範圍、timeout 與確認操作；無法驗證時不宣稱安全。
- 每個任務必須展示作用 Repo；UI 不得因 Focus 切換而靜默改變任務目標。

## Webview 溝通

- 使用有判別欄位的 message 協定 `{type, requestId?, payload?}`；嚴格驗證 type/payload/大小，host 端再授權。
- 在 `onDidDispose` 中釋放 event listener；處理 context cancellation 與重新開啟狀態。
- 用 `webview.postMessage` 主動推送狀態、`acquireVsCodeApi().setState/getState` 儲存非敏感 UI state。

## 交付要求

提供 UI 架構表、資料流、狀態圖、可驗收條件；若需要 Webview，解釋為何公開原生 API 不夠。
