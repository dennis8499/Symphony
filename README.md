# Symphony for GitLab

Symphony 在 VS Code 桌面版中，將符合條件的 GitLab Issue 交給本機 Codex。每張 Issue 有自己的工作目錄，變更會先存成本機審查版本。**只有你檢視差異、核對發布摘要並明確確認後，Symphony 才會推送並建立草稿合併請求（MR）。**

## 安裝與連線

1. 準備 VS Code 1.100 以上版本、Git、已登入且支援 app-server 的原生 Codex CLI。Windows 需先完成 Codex 沙箱設定。使用「從 VSIX 安裝」安裝擴充功能，開啟信任的工作區。若找不到 Codex，請在使用者設定將 `symphony.codexExecutable` 設為執行檔絕對路徑。
2. 在活動列開啟 **Symphony**，選擇「在此視窗取得管理權」及「連線至 GitLab」。輸入 GitLab HTTPS 基底網址、群組完整路徑或數字 ID，以及具備 `api` 範圍的個人存取權杖。權杖存於 VS Code SecretStorage。使用私人 CA 時，先將 `symphony.gitlabCaFile` 設為 PEM 憑證的絕對路徑。只有本機 `127.0.0.1` 允許 HTTP，該連線不提供 TLS 加密。
3. 側欄與「開啟儀表板」會顯示群組及子群組內指派給你且尚未關閉的 Issue。分享進群組的外部專案不在派送範圍。請先確認 GitLab 帳號的 commit 電子郵件及專案的複製、推送和建立 MR 權限。

## 從 Issue 到草稿 MR

1. 選擇「標記待派送」，將 `symphony:ready` 加到 GitLab Issue。其他標籤會保留。選擇「開始派送」，Symphony 約每 30 秒同步一次，每次執行一張 Issue。派送已啟用時，標記後可能立即開始。
2. 派送前會重新確認資格，並檢查 `symphony/<user-id>/<issue-iid>` 是否已有遠端分支或開啟中的 MR。若有衝突，請先在 GitLab 核對。同一來源與目標已有關閉或合併的 MR 時，也會暫停派送，避免建立重複草稿。若需展開新工作，請另建 Issue。Symphony 從預設分支建立工作目錄，同一 Issue 重試時沿用該目錄。沒有變更時會結束任務，有變更時會建立固定的本機 commit。
3. 選擇「審查變更」，在目前管理視窗至少開啟一個該版本的差異檔。再選「檢視發布摘要」，在唯讀的 `publish-summary.txt` 核對專案、Issue、來源及目標分支、commit、完整檔案清單及未開啟數。請逐一確認重要檔案及測試結果。
4. 在這份摘要的編輯器標題列或命令選擇區選「確認發布」，再選「發布草稿 MR」。推送包含**整個審查 commit**，即使部分檔案未開啟也會納入。工作目錄後續的修改不會混入。後續審查與合併請在 GitLab 進行。

關閉摘要、重新開啟另一份摘要、切換管理視窗或審查資料改變時，請重新檢視最新版本。發布會核對登入帳號、Issue 資格、目標專案、預設分支、工作目錄、Git 參照、commit、基底及檔案樹。遠端已有不同版本時會停止。預設分支改名後，可選「針對新的預設分支重建審查」，原工作目錄與歷史版本會保留。

## 工作流程與專案指引

此工具沿用 [Symphony 規格](https://github.com/openai/symphony/blob/main/SPEC.md) 的派送、狀態核對、工作目錄隔離與重試設計，並為 GitLab 和 VS Code 採用單工派送與人工發布。

- 每次派送重新讀取 **Issue 工作目錄根目錄**的 `WORKFLOW.md`。只有缺檔時才使用 VSIX 隨附的繁體中文指引。擴充功能不會把預設檔寫入專案。已有空白檔時不附加工作流程文字。
- 專案檔須為工作目錄內的 UTF-8 一般檔案，大小上限 128 KiB。連結、過大或讀取失敗時會停止並顯示錯誤。開頭成對的 `---` YAML 區塊會略過，Markdown 本文按原文附加到 Issue JSON 提示。這個版本不解析 Liquid 變數，也不從 YAML 設定排程、憑證或 hooks。
- 每次嘗試使用一個暫時的 Codex 工作階段與一個回合，沿用本機模型和推理設定，時限 30 分鐘。只允許沙箱寫入該工作目錄，關閉沙箱網路、網頁搜尋、外部 MCP 工具、外掛、hooks 與子代理。模型服務本身仍需連線。若無法確認隔離或要求人工輸入，請依提示檢查環境與工作目錄，再選「重試任務」。
- 快照依 Git 追蹤及忽略規則收集工作目錄變更，包含強制加入索引的忽略檔。建立快照使用獨立索引，保留原本的暫存狀態。Git LFS 變更須另行手動處理。請確認敏感檔案及生成檔已排除。

## 暫停、交接與復原

- 「移除待派送標籤」會取消這張 Issue 的派送與發布資格。在 Symphony 移除成功時，執行中的任務會收到停止通知。從 GitLab 移除、關閉或取消指派後，下次成功同步時會停止。「停止派送」會中止目前任務，已開始的發布會先完成。
- 暫時性執行錯誤會依序等待至少 30、60 秒，再於同步時重試。第三次失敗或需要人工處理時，該 Issue 暫停，其他符合資格的 Issue 仍可派送。「查看輸出」可查詢診斷資訊。儀表板保留目前視窗最近 200 筆事件。
- 每個 VS Code 使用者設定檔只允許一個管理視窗，啟動時須手動取得管理權。一般交接會保留派送設定。若選擇等任務完成或先停止任務，請在原視窗釋放後再次取得管理權。跨電腦或不同設定檔無法協調，建議每張 Issue 由一人處理。切換群組預設停止派送。
- 異常中斷時請先確認舊 Codex 程序已結束，再選「確認舊任務已停止」。能核對候選 commit 的任務回到人工審查，其他未完成的任務保留工作目錄供檢查，再由你決定是否重試。若無法儲存狀態，先排除磁碟問題再復原。
- GitLab 明確以 HTTP 429 拒絕發布時，依 `Retry-After` 等候，缺少有效指示時等候 30 秒。到期後需重新檢視差異、摘要與確認發布。交接或重啟會保留等待期限。
- 「發布結果待核對」表示可能已送出建立草稿 MR 的請求。「核對發布結果」只查詢 GitLab，不重送建立請求。即使 Issue 已關閉、取消指派、工作目錄遺失或專案已封存，只要原帳號仍能在目前群組範圍讀取專案、來源分支及 MR，即可核對。若持續查無相符的開啟中草稿，請保留本機紀錄並在 GitLab 檢查。

## 升級至 0.1.4

更新前請停止派送，等候正在進行的發布完成，核對待確認的草稿，並備份該設定檔的 `globalStorage/symphony-local.symphony-gitlab`。更新後重新載入所有 VS Code 視窗。

新版在 `v2` 子目錄建立任務紀錄及工作目錄。首次使用沿用既有 GitLab 連線資料並關閉自動派送。舊任務、工作目錄及執行中標記會留在原處，不會遷移或續跑。**啟用前請核對 GitLab 上仍有 `symphony:ready` 的 Issue**，移除不應再執行的標籤。需要回復舊版時，請先停止派送、備份新版資料並核對遠端結果，再還原對應的 VSIX 及備份。

## 建置與驗證

需要 Node.js 22 以上版本、Git、含 `wasm32-unknown-unknown` 目標的 Rust 及 `wasm-pack`。Windows 請使用已安裝 Visual Studio C++ 建置工具與 Windows SDK 的開發人員終端機。

```text
npm ci
npm run verify
npm run test:dashboard
npm run test:extension
npm run test:codex:live
npm run test:gitlab:container
npm run package
npm run test:vsix
```

- `verify` 檢查 Rust 格式、執行 Rust 測試、建置 WASM、編譯 TypeScript、執行主程式測試及同步效能測試。
- 儀表板及擴充功能測試使用隔離的 Chrome、VS Code 桌面版設定檔。可用 `SYMPHONY_CHROME_EXE` 與 `SYMPHONY_CODE_EXE` 指定路徑。
- `test:codex:live` 使用已設定的本機 Codex CLI 與迴圈位址的模擬模型服務。可用 `SYMPHONY_CODEX_EXE` 指定原生執行檔。
- `test:gitlab:container` 需要本機 Docker 已有 `gitlab/gitlab-ce:16.11.10-ce.0` 映像。測試使用拋棄式 HTTPS 實例並於結束後移除。只在本機測試環境執行。
- `package` 依清單封裝，使用新檔名並保留既有 VSIX。`test:vsix` 核對來源與產物雜湊後，在暫存目錄安裝 VSIX，檢查命令、設定、內附工作流程及 WASM。來源或建置輸出變更後須重新封裝。
- GitLab CI 預設在 Windows Runner 執行驗證與封裝，桌面、Codex 和 Docker 整合測試在對應的隔離 Runner 手動觸發。
