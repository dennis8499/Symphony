# Symphony for GitLab

Symphony 在 VS Code 開啟期間，將 GitLab CE 16.11.10 的 Issue 派送給本機 Codex。你可以在 VS Code 審查變更，準備好後再發布分支與草稿合併請求。

## 連線與操作

1. 在 VS Code 桌面版使用「從 VSIX 安裝」安裝擴充功能。Windows 工作流程需要 Git、非 Microsoft Store 版的 PowerShell 7，以及已設定 Windows 沙箱且已登入的 Codex CLI 0.177.3 以上版本。若使用可攜版 PowerShell，請在 Symphony 的全域設定指定其 `pwsh.exe` 路徑。可用「檢查 SDLC 執行環境」確認本機工具與封裝狀態。
2. 開啟活動列的 **Symphony** 圖示，在要使用的視窗選擇「在此視窗取得管理權」，再選擇「連線至 GitLab」。依序輸入 GitLab HTTPS 基底網址、群組完整路徑或數字 ID，以及具有 `api` 範圍的個人存取權杖。僅 `127.0.0.1` 的本機服務可使用 HTTP；權杖在此連線上不經 TLS 加密。權杖儲存在 VS Code SecretStorage。若伺服器使用私人 CA，請先在使用者設定指定 **Symphony: GitLab Ca File** 的 PEM 憑證路徑。
3. 側欄與「開啟儀表板」會顯示目前群組及子群組中，指派給你且尚未結束的 Issue。選擇「標記待派送」會在 GitLab 加上 `symphony:ready`；若標籤不存在，GitLab 可能建立專案標籤。選擇「開始派送」後，Symphony 約每 30 秒同步一次，並一次執行一個符合條件的 Issue。標記時如果派送已啟用，任務可能立即開始。
4. 任務顯示「待審查」後，選擇「審查變更」並開啟檔案差異。確認需要審查的檔案後，選擇「發布草稿合併請求」並確認顯示的 commit。擴充功能要求先開啟此 commit 的至少一個差異檔，並不會判斷所有檔案是否已審查。發布分支格式為 `symphony/<user-id>/<issue-iid>`；後續審查與合併請在 GitLab 進行。

移除待派送標籤會使 Issue 失去派送及後續發布資格。從 Symphony 移除標籤成功時，執行中的該任務會收到停止通知；若從 GitLab 外部移除，需等待下次成功同步才會停止。停止派送也會中止目前執行的任務，但不會取消已開始的合併請求發布。

同一個 VS Code 使用者設定檔一次只有一個管理視窗。開啟或重新載入視窗時不會自動取得管理權；沒有管理視窗時不會派送。其他視窗可查看目前可取得的資料，並選擇「在此視窗取得管理權」：若管理視窗閒置會直接切換；若有任務執行，可選擇等待完成或停止任務。發布會先完成。原視窗釋放後，請在新視窗再次手動取得管理權。管理視窗也可主動選擇「釋放管理權」。

管理權切換不會變更自動派送設定。若派送已啟用，取得管理權後可能立即執行，剛停止的 Issue 也可能再次被派送。若 VS Code 異常結束，請確認先前的本機 Codex 任務已停止，再使用「確認舊任務已停止」恢復派送。這些規則只協調同一台電腦及同一設定檔的視窗，不會阻止其他電腦派送相同的 Issue。更新擴充功能後請重新載入所有 VS Code 視窗，讓各視窗使用相同版本的管理權協定。

非 Windows 系統的管理協調使用本機迴圈位址；共用同一份 VS Code 設定檔的程序需位於相同網路命名空間，不支援跨容器共享該設定檔。若協調埠 `127.0.0.1:19019` 或無法辨識的候選埠被其他程式占用，Symphony 會拒絕取得管理權；排除占用後可重新嘗試。

儀表板顯示連線狀態、任務總覽與目前視窗最近 200 筆即時事件。這些事件來自目前可取得的執行紀錄，不包含 Codex 對話或逐步操作串流。切換帳戶、群組或重新載入擴充功能時，事件會清除；需要診斷時可選擇「查看輸出」。

## SDLC 工作流程與設定

每張派送的 Issue 預設使用內附的 CodexSDLC 5.3.1，並保留專案的 `AGENTS.md` 與 `WORKFLOW.md`。一張 Issue 對應一個 GitLab repo。專案中的 `sdlc.config.json` 明確設定優先；未設定的模型、推理深度與審核輪數使用 Symphony 的應用程式設定。可在命令面板使用「設定 SDLC 代理模型與推理深度」，模型清單由本機 Codex 提供；PowerShell 路徑及審核輪數可在 Symphony 設定中調整。執行中任務保留開始時的設定，變更全域設定會套用到新任務。

分析階段會先準備規格並顯示完整內容，取得明確核准後才進入實作。核准後若規格或資料模型變更，必須重新確認；交付時可以在規格末尾新增日期格式為 `YYYY-MM-DD` 的交付紀錄。分析階段的 Codex 工作階段使用唯讀沙箱，外部工具仍依使用者原本的 Codex 設定運作。

任務需要你決定時，Issue 會顯示「等待回覆」；選擇「回覆 SDLC 問題」檢視並回答。等待期間不會派送其他 Issue，也不計入 30 分鐘的執行時間。若 VS Code 或 Codex 中斷，先依畫面確認舊任務已停止，再恢復任務；未完成的問題會重新提出，先前未完成的工具批准不會沿用。

Codex 的工具與互動使用既有 Codex 設定。Symphony 不維護獨立的伺服器選擇或工具批准設定；Codex 需要人工回覆時，任務會等待使用者。

首次使用 SDLC hooks 或內附執行環境版本變更時，Symphony 會顯示確認；核准後只登記已核對的 hook 信任雜湊。若識別鍵已有其他信任設定，Symphony 會停止以避免覆寫。若專案已安裝不同版本的 SDLC，或已定義重複的 SDLC hooks，也會先停止並提示處理。專案建置檢查在 Codex 沙箱中執行，啟動前會確認網路、工作目錄與獨立暫存目錄的隔離狀態；無法確認時會停止。

目前即時寫入檢查能辨識一般 `exec_command` 與帶命令的 `write_stdin`。若背景程序後續只透過不帶命令的 `write_stdin` 輪詢，該事件沒有足夠資訊可靠辨識哪些檔案剛被寫入；交付檢查仍會執行，但不能把這種情況視為已完成即時掃描。

`bdd-docs/` 在本機依帳戶與專案保留，可供後續 Issue 沿用；上游及本機同時修改同一份文件時會停止，兩份內容都保留。審查 commit 保留基底版本已追蹤的 SDLC 文件與工具，但不納入本機新增或修改的 `bdd-docs/`、`sdlc.config.json`、內附工作流清單中的工具檔及本次執行的測試結果檔。其他專案檔案，包括程式、測試、套件清單、應用程式設定與資料庫 migration，仍可納入。SDLC 文件不隨 commit 分享，CI 或同事若沒有本機規格，無法執行依賴該規格的比對，應回報無法執行。只有 SDLC 交付檢查通過後，任務才會進入審查；未阻擋交付但未完成的檢查會顯示在 Issue 狀態。

預設分支在審查期間改變時，可選擇「針對新的預設分支重建審查」；舊工作目錄會保留。Git LFS 變更需在本機手動審查及發布。審查 commit 使用 GitLab 個人資料中的 commit 電子郵件。

## 建置與驗證

安裝 Node.js 22 以上版本、含 `wasm32-unknown-unknown` 目標的 Rust，以及 `wasm-pack`。Windows 請使用具備 Visual Studio C++ 建置工具和 Windows SDK 的開發人員終端機。

```text
npm ci
cargo test --locked --manifest-path core/Cargo.toml
npm test
npm run test:extension
npm run package
npm run test:vsix
```

`npm run test:extension` 與 `npm run test:vsix` 會使用隔離的 VS Code 桌面版設定檔；後者會先確認來源、建置輸出及 VSIX 雜湊都與最新封裝紀錄一致，再安裝到暫存擴充功能目錄。來源或輸出變更後，請重新封裝。封裝使用明確的檔案清單並產生新的檔名，不覆寫既有 VSIX。若 VS Code 不在預設位置，請將 `SYMPHONY_CODE_EXE` 設為原生 VS Code 執行檔路徑；若要測試指定 VSIX，可用 `SYMPHONY_VSIX` 指定。封裝後的擴充功能包含 Wasm、JavaScript 綁定、SDLC runtime、儀表板資源與活動列圖示。

建置時會從工作區的 `CodexSDLC/` 產生獨立 runtime 並納入 VSIX；原始目錄也必須隨專案提供。`npm test` 包含 runtime 產生器測試。若要以本機 Codex、PowerShell 7 及本機替身模型執行額外驗證，設定 `SYMPHONY_TEST_REAL_SDLC=1` 後執行 `npm run test:sdlc:live`。測試不會呼叫外部模型服務，也不會寫入 Codex hook 信任設定；恢復測試會建立並刪除自己的暫存 Codex 對話。

執行 `npm run test:gitlab` 時，請使用迴圈位址上可丟棄的 `gitlab/gitlab-ce:16.11.10-ce.0` HTTPS 執行個體，並設定 `SYMPHONY_GITLAB_TEST_URL`、`SYMPHONY_GITLAB_TEST_CA_FILE` 及 `SYMPHONY_GITLAB_TEST_ADMIN_FILE`。後兩者分別指向 PEM CA 憑證與測試管理員 `api` 權杖檔案。測試會確認伺服器版本，並建立隔離的群組、專案及使用者；完成後請移除測試執行個體。
