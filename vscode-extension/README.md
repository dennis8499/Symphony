# Symphony GitLab

在 VS Code 選擇 GitLab Merge Request，一鍵啟動 **Merge Review** 或 **Release Review**。Symphony 會固定審查版本，在背景執行，並讓你從側欄開啟本機報告。

## 開始使用

1. 在 Windows 的 VS Code 開啟 `vscode-extension/` 資料夾。在整合終端執行 `npm.cmd ci`，第一次使用時安裝開發依賴。
2. 按 **F5**。VS Code 會先編譯，再開啟 Extension Development Host。於新視窗信任工作區後，從左側活動列開啟 **Symphony GitLab**。
3. 在 **合併請求** 點 **設定 GitLab 連線**，輸入 HTTPS 站台、`namespace/project` 或專案 ID，以及具 `read_api` 和 `read_repository` 的 Personal Access Token。擴充套件會以 VS Code SecretStorage 保存 Token。
4. 在 **審查任務** 點工具圖示設定本機環境。選擇已安裝 WorkflowKit 的根目錄、Python 的 `python.exe`，以及已登入的 Codex CLI 的原生 `codex.exe`。首次啟動審查也會引導你完成這一步。
5. 將滑鼠移到 MR 上，點 **啟動 Merge Review** 或 **啟動 Release Review**。也可以從該列的右鍵選單啟動。從 **審查任務** 查看狀態、取消，或點擊已完成的任務開啟 Markdown 報告。

## 本機需求

- 桌面版 VS Code 1.100.0 或更新版本、Windows、Git for Windows 2.32 或更新版本、Python，以及支援 0.170.0 App Server 介面的原生 Codex CLI。從原始碼開發時也需要 Node.js 與 npm。先以 Codex CLI 登入，並完成 Windows sandbox 設定。選擇 `codex.exe` 時請使用 CLI 安裝提供的二進位檔。
- 已經安裝具 `ReviewLaunchRequest/v1` 的 WorkflowKit，含 Merge Reviewer 和 Release Reviewer。擴充套件會驗證選定安裝的工具及其啟動契約。
- 一個 GitLab CE 16.11.10 專案。若站台使用內部 CA，請讓 VS Code 的 Node.js 信任該 CA，並將 CA 安裝到 Windows 信任庫，或指定 Git 使用的 CA 檔案。Symphony 會在擷取時套用該站台的 Git TLS 信任設定並驗證憑證。兩種審查以 MR 當前目標分支的提交作為比較基礎。

## 審查狀態

每個 VS Code 工作區一次處理一項審查。擷取的提交如果與點選時記錄的版本不同，任務會標為受阻。重新整理 MR 後，可以從清單啟動新審查。

側欄收起時任務會繼續執行。關閉 VS Code 時背景程序停止，任務紀錄及已保存的快照會保留。重開後可手動續跑有有效快照的任務。Codex CLI 更新後，可從審查工具設定驗證新的執行檔，再續跑原審查。明確取消的任務可從 MR 清單重新啟動。

報告保存在擴充套件管理的本機任務目錄下，各任務的 `repo/review-reports/` 內。WorkflowKit 更新後，側欄仍可用原生收據驗證並開啟既有報告。Release Review 報告內有可編輯的 Checklist。GitLab 連線用於讀取 MR 和取得審查版本。

首版由你手動啟動 MR 審查。工作目錄隔離及背景執行採用 [OpenAI Symphony 規格](https://github.com/openai/symphony/blob/main/SPEC.md) 的設計方向。
