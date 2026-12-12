# Symphony for GitLab

Symphony 在 VS Code 開啟期間，將 GitLab CE 16.11.10 的 Issue 派送給本機 Codex。你可以在 VS Code 審查變更，準備好後再發布分支與草稿合併請求。

## 連線與操作

1. 在 VS Code 桌面版使用「從 VSIX 安裝」安裝擴充功能。Windows 工作流程需要應用程式 `PATH` 中有 Git、已設定 Windows 沙箱且已登入的 Codex CLI 0.175.0。
2. 開啟活動列的 **Symphony** 圖示，在要使用的視窗選擇「在此視窗取得管理權」，再選擇「連線至 GitLab」。依序輸入 GitLab HTTPS 基底網址、群組完整路徑或數字 ID，以及具有 `api` 範圍的個人存取權杖。權杖儲存在 VS Code SecretStorage。若伺服器使用私人 CA，請先在使用者設定指定 **Symphony: GitLab Ca File** 的 PEM 憑證路徑。
3. 側欄與「開啟儀表板」會顯示目前群組及子群組中，指派給你且尚未結束的 Issue。選擇「標記待派送」會在 GitLab 加上 `symphony:ready`；若標籤不存在，GitLab 可能建立專案標籤。選擇「開始派送」後，Symphony 約每 30 秒同步一次，並一次執行一個符合條件的 Issue。標記時如果派送已啟用，任務可能立即開始。
4. 任務顯示「待審查」後，選擇「審查變更」並開啟檔案差異。確認需要審查的檔案後，選擇「發布草稿合併請求」並確認顯示的 commit。擴充功能要求先開啟此 commit 的至少一個差異檔，並不會判斷所有檔案是否已審查。發布分支格式為 `symphony/<user-id>/<issue-iid>`；後續審查與合併請在 GitLab 進行。

移除待派送標籤會使 Issue 失去派送及後續發布資格。從 Symphony 移除標籤成功時，執行中的該任務會收到停止通知；若從 GitLab 外部移除，需等待下次成功同步才會停止。停止派送也會中止目前執行的任務，但不會取消已開始的合併請求發布。

同一個 VS Code 使用者設定檔一次只有一個管理視窗。開啟或重新載入視窗時不會自動取得管理權；沒有管理視窗時不會派送。其他視窗可查看目前可取得的資料，並選擇「在此視窗取得管理權」：若管理視窗閒置會直接切換；若有任務執行，可選擇等待完成或停止任務。發布會先完成。原視窗釋放後，請在新視窗再次手動取得管理權。管理視窗也可主動選擇「釋放管理權」。

管理權切換不會變更自動派送設定。若派送已啟用，取得管理權後可能立即執行，剛停止的 Issue 也可能再次被派送。若 VS Code 異常結束，請確認先前的本機 Codex 任務已停止，再使用「確認舊任務已停止」恢復派送。這些規則只協調同一台電腦及同一設定檔的視窗，不會阻止其他電腦派送相同的 Issue。更新擴充功能後請重新載入所有 VS Code 視窗，讓各視窗使用相同版本的管理權協定。

非 Windows 系統的管理協調使用本機迴圈位址；共用同一份 VS Code 設定檔的程序需位於相同網路命名空間，不支援跨容器共享該設定檔。若協調埠 `127.0.0.1:19019` 或無法辨識的候選埠被其他程式占用，Symphony 會拒絕取得管理權；排除占用後可重新嘗試。

儀表板顯示連線狀態、任務總覽與目前視窗最近 200 筆即時事件。這些事件來自目前可取得的執行紀錄，不包含 Codex 對話或逐步操作串流。切換帳戶、群組或重新載入擴充功能時，事件會清除；需要診斷時可選擇「查看輸出」。

Codex 除了 Issue 內容，也會使用工作目錄中 `WORKFLOW.md` 的 Markdown 內容作為選用指示。執行時只能寫入該 Issue 工作目錄，不開放工具網路或外部工具。若需要設定、權限或人工輸入，請查看輸出並檢查工作目錄，再選擇「重試任務」。預設分支在審查期間改變時，可選擇「針對新的預設分支重建審查」；舊工作目錄會保留。Git LFS 變更需在本機手動審查及發布。審查 commit 使用 GitLab 個人資料中的 commit 電子郵件。

## 建置與驗證

安裝 Node.js 22 以上版本、含 `wasm32-unknown-unknown` 目標的 Rust，以及 `wasm-pack`。Windows 請使用具備 Visual Studio C++ 建置工具和 Windows SDK 的開發人員終端機。

```text
npm ci
cargo test --locked --manifest-path core/Cargo.toml
npm test
npm run test:extension
npm run package
```

`npm run test:extension` 會使用隔離的 VS Code 桌面版設定檔。若 VS Code 不在預設位置，請將 `SYMPHONY_CODE_EXE` 設為原生 VS Code 執行檔路徑。封裝後的擴充功能包含 Wasm、JavaScript 綁定、儀表板資源與活動列圖示。

執行 `npm run test:gitlab` 時，請使用迴圈位址上可丟棄的 `gitlab/gitlab-ce:16.11.10-ce.0` HTTPS 執行個體，並設定 `SYMPHONY_GITLAB_TEST_URL`、`SYMPHONY_GITLAB_TEST_CA_FILE` 及 `SYMPHONY_GITLAB_TEST_ADMIN_FILE`。後兩者分別指向 PEM CA 憑證與測試管理員 `api` 權杖檔案。測試會確認伺服器版本，並建立隔離的群組、專案及使用者；完成後請移除測試執行個體。
