# VS Code Extension UI 選型表

| Surface | 典型用途 | API | 何時避免 |
| --- | --- | --- | --- |
| Command | 啟動/刷新/取消 | `registerCommand` | 長時間互動而未提供進度 |
| Quick Pick | 單次模式/Repo 選擇 | `showQuickPick` | 大量長期狀態展示 |
| Tree View | Workspace, Repo, Session | `TreeDataProvider` | 複雜 Markdown 對話 |
| Status Bar | 連線/簡短執行狀態 | `createStatusBarItem` | 長訊息/需大量資訊 |
| Output Channel | 日誌與除錯 | `createOutputChannel` | 冒用使用者聊天 UI |
| Webview View | 狹窄互動側欄 | `registerWebviewViewProvider` | 原生 views 足以達成 |
| Webview Panel | 大型複雜內容 | `createWebviewPanel` | 一個簡單的表單或通知 |

## 多 Repo 動作守則

- WorkspaceFolder URI 與 repository root URI 不必相等；同一 folder 可含多 Git Repo。
- 每個 task 以 repository identity 綁定，UI 切換 workspace 不代表 task 應遷移。
- 高風險 Approval 必須顯示 repo + action + scope，任何資料無法驗證都不允許預設通過。
