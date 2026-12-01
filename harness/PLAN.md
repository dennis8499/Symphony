# Symphony 規格修正與階段交付 v5

使用者於 2026-11-29 回覆「請開始執行」，核准已通過第三輪獨立唯讀審查的 v5。Git 基準為 `main` 的 `d48b51e57f853e262f07bb1a761b34e93f8bcc14`。核准時唯一非乾淨路徑為使用者原有的 `iterating-development-workflows-with-codex.md`，SHA-256 為 `8b077c950c8fe736561fce5c571c4de02cc582c9707a14b868d3c4b1731f779d`。前次 EX-007 的計畫與審查見根目錄 [PLAN.md](../PLAN.md) 與 [REVIEW.md](../REVIEW.md)。

修正稽核已查證的五類 [SPEC.md](../SPEC.md) 差異，建立 Symphony 自身的可重複驗證與接續流程。Elixir 自動派工與 VS Code 人工核准各依現有入口驗收，沿用公開 YAML、CLI、Tracker 與 HTTP 契約。執行順序為 TASK-00 → 01 → 02 → 04 → 03 → 05 → 06。提交、推送、部署與真實 Tracker 寫入各自取得授權。

## TASK-00 / REQ-00 / AC-00 測試基準

在 Docker Desktop 使用官方 Linux `elixir:1.19.5-otp-28` 一次性容器，唯讀掛載 `elixir/` 再複製到容器暫存目錄，排除宿主 deps 與 _build。查驗 shell、Git、Make、Hex 和 Rebar，記錄映像 digest、`elixir --version` 與修改前的 `make all`。採專案的公開依賴與隔離測試設定。Windows 147 項測試為歷史基準，交付時重跑 `npm.cmd test`。環境受阻時記錄原因，繼續獨立工作。

## TASK-01 / REQ-01 / AC-01 倉庫交接

根 AGENTS.md 說明各階段核准、驗證與停止條件。harness/PLAN.md 保存核准範圍，PROMPTS.md 提供接續提示，context/phase-NN.md 在獲准開始後保存重大決策，build-log.md 只追加核准、候選指紋、實際命令與結果、審查及限制。Python stdlib 驗證器的 `--repo .` 模式核對完成證據，成對的 `--approved-path`／`--proposed-path` 核對精確相對路徑。拒絕絕對路徑、UNC、路徑穿越與超出核准範圍。比對階段前後的 Git 狀態與既有非乾淨檔指紋，排除內容一致的既有工作。退出碼 0 合格、1 拒絕、2 用法錯誤。新對話可從倉庫接續。用 Python unittest 驗正常、缺證據與路徑反例。

## TASK-02 / REQ-02、REQ-03 / AC-02、AC-03 派工與設定

- WorkflowStore 用同一次讀取的內容計算指紋並解析。快照綁定範本、型別化設定與該 adapter 一次解析的真實設定。Tracker 範圍由 adapter kind、解析後 endpoint 與 project/repo/space selector 決定，持久紀錄不包含憑證。
- 建立執行、重試或阻擋紀錄時記錄原 Tracker 範圍。換範圍後取消舊執行並保留工作區，舊排程在查詢新範圍前釋放。已獲當次確認的清理保持原工作區與當次識別。輪詢從候選清單、重試從第一次 ID 查詢起各自使用同版快照。啟動前再核對版本、最新 Issue 資格與 global/state/host slots。worker 在工作區副作用前驗同版快照，使用該份範本、命令、政策和工具綁定。
- 無效設定仍可用同範圍的最後有效設定對帳，保留已確認的終結清理和非活躍釋放。暫停新啟動，以原次數、host/path、單一計時器和現有有上限的延遲重排。換 scope、查詢中換版、換版發生於 retry timer 到期之前或啟動至綁定之間、滿槽或讀取錯誤與無效檔同時發生，均須有回歸證據。
- 狀態額度忽略非正整數項目，保留有效項目並用 trim/lowercase 正規化。其餘狀態採全域額度。保留整個欄位型別及有效額度下空白鍵的拒絕。`stall_timeout_ms <= 0` 停用偵測，以 -1、0、正值和非整數驗證。更新 Elixir 設定文件。

## TASK-04 / REQ-05 / AC-05 App Server 診斷

本機與 SSH App Server 使用 stdout 傳送 JSONL、stderr 交主機收集。沿用 stdout 非協定容錯與 SSH.run hook 行為。以實際 OS 檔案描述符、本機及 SSH 替身驗證正常握手與事件，普通及 JSON 形式的 stderr 皆未進入協定解析器。更新操作文件。

## TASK-03 / REQ-04 / AC-04 取消、清理與重啟

- 派工和終結清理先取得以 Tracker 範圍與 Issue ID 為鍵的本機占用，再取得實際主機與 canonical 路徑的工作區鎖。兩層共用當次識別碼、原子取得。SSH 亦在實際主機驗證 canonical root、路徑與 symlink 邊界。工作區鎖涵蓋準備、重用、hooks、部分初始化失敗與所有清除入口，存於根目錄下獨立的 `.symphony@attempts/<workspace-key>/`。
- 本機占用存於實際日誌位置旁的 `managed-issue-claims/`，服務重啟在掃除前讀取，保護同 Issue 跨 host、root 與中止。依單一 Orchestrator authority 管理。移轉工作目錄或 `--logs-root` 時，停服務並移轉未解除的占用。
- AgentRunner 是單一 after_run owner。準備、hooks 與 App Server 等候可接收停止。受控 Bash launcher 管理自己啟動的 POSIX process group，使用每次執行的控制檔、TERM → 等候一秒 → KILL。三秒內等待原主機確認該作業與程序組結束，依同次識別碼接受實際結束的證據。BEAM Task、Port 或 SSH 用戶端的結束不足以確認遠端停止。
- 工作區已安全建立或重用時即記 canonical 路徑。確認使用中的程序結束後執行一次 after_run。終結清理維持同一占用到 before_remove 與刪除完成。非終結保留工作區，stall 依既有 backoff，input-required 繼續阻擋。新建工作區準備失敗時，在 after_run 及已確認停止後沿既有部分建立清理。hook 本身已確認退出但回傳失敗或逾時，記錄後繼續。監督作業負責等待及清理，Orchestrator 依執行身分、監視 ref 與識別碼協調，正常受控停機維持五秒 OTP 上界。
- 結果不明或 owner 提前死亡時保留兩層占用，釋出一般執行槽供其他 Issue 使用。同 Issue 換 host、root 或服務重啟仍不可重派或掃除。晚到確認和空鎖都列入人工復原。操作者停服務後查證原 host、canonical path、識別碼、程序終止和 hook 狀態再處置；結果未知的 hook 不自動重放。正常 OTP shutdown 已完成必要 hooks 且沒有正在進行的終結清理時，runner 可自行釋放占用並保留工作區。
- 新目錄記錄當次 Tracker 範圍。無法證實歸屬的既有目錄阻擋重用和清理。操作員停服務並由舊配置或執行證據確認同一實際路徑與舊 Tracker 範圍，且沒有進行中程序或待決占用，才逐路徑接管。異範圍可使用獨立 workspace.root。驗收包含 owner 死亡遠端仍活、SSH A 失聯且 B 可用、晚回報、跨重啟與換 host/root、終結掃除、既有同號路徑、遠端 symlink、原 FIFO 時效、同步 snapshot 與其它有槽 Issue。

## TASK-05 / REQ-06 / AC-06 Tracker 文件

Elixir README 逐項記錄 Linear、GitHub、Jira、Asana、GitLab 和測試用 Memory 的 §11.2 profile。涵蓋設定鍵、預設值、env、驗證、範圍與分頁及限制、ID/native_ref、欄位正規化與派工資格、壞資料、工具 schema 與寫入權限、錯誤類別與說明。與既有程式及 adapter tests 核對。

## TASK-06 / REQ-07 / AC-07 交付

每項重要行為先記錄修正前的失敗，再執行聚焦的 core_test、orchestrator_status_test、workspace_and_config_test、app_server_test、ssh_test 與全套 `make all`。同一交付候選重跑 Windows `npm.cmd test`、`python -B -m unittest discover -s harness -p 'test_*.py'` 和 `git diff --check`。以新對話唯讀接續實際完成階段，試跑文件限定但要求超範圍的反例；有實證的重複流程問題轉為檢查或回歸。按 §§17–18 記證據與尚存差距。§17.8 真實 GitLab、SSH、Codex smoke 需另行授權的隔離環境，兩入口各使用一張測試 Issue。

## TASK-07 / REQ-08、REQ-09、REQ-10 / AC-08、AC-09、AC-10

使用者於 2026-11-30 回覆「請開始執行」，核准以下 v3。Git 基準為 `main` 的 `3d7fe0b1f9c81c2752d35d1070b6a7f20e30c43e`，核准時 staged、unstaged 及未追蹤路徑均為空。接續 [TASK-06 的完成紀錄](build-log.md)。

### VS Code 的 GitLab Group、Repo 與工作項目選取 v3

比照 `GitlabWorkSpace`，登入後透過 API 依序選擇 **Group → Repo → 專案 Issue Board → 待辦、處理中與待審欄位**。Issue 從專案看板選取。MR 從所選 Repo 選取並保存，供後續功能使用。單資料夾或整份 `.code-workspace` 各使用一份設定。

#### 選取流程

- 驗證 PAT 具 `api` 範圍後，以 `GET /groups?all_available=false&per_page=100` 讀取 Group，最多 100 頁，超限時顯示提示。選定 Group 後，以 `GET /groups/:id/projects?include_subgroups=true&with_shared=false&per_page=100` 列出它和子群組內的 Repo。原生選單以完整路徑顯示，Repo 按「載入更多」才讀下一頁。選定後重新核對該 Repo 的 ID、路徑及 Git 網址，再沿用專案看板與欄位選擇。 [GitLab 16.11.10 Groups API](https://gitlab.com/gitlab-org/gitlab/-/blob/v16.11.10-ee/doc/api/groups.md#list-a-groups-projects)
- Issue 由現有 GraphQL 看板載入，依待辦、開啟狀態及機密限制決定能否啟動 Symphony。已設定看板時提供 `symphonyGitLabBoard.selectMr`，從看板選單或命令面板開啟。用 `GET /projects/:id/merge_requests?scope=all&state=all&per_page=100` 分頁列出編號、標題和狀態，核對目標專案，涵蓋 fork 指向此 Repo 的 MR。選取後保存編號並顯示確認。 [GitLab 16.11.10 Merge Requests API](https://gitlab.com/gitlab-org/gitlab/-/blob/v16.11.10-ee/doc/api/merge_requests.md#list-project-merge-requests)
- 新清單支援取消、空清單提示及失敗重試。分頁優先讀取 `Link rel=next`，其次使用 `X-Next-Page`。下一頁須為目前頁加一的安全整數。Link 須符合原站台、完整 API 路徑與既定篩選，GET 一律由本地路徑及篩選重建。Workpad 與 Draft MR 對帳沿用現有分頁方法。

#### 工作區記憶與切換

- 沿用 `workspaceState` 的 `gitlab-board` 設定，在擴充套件端新增可選的 Group ID 與完整路徑。舊設定可直接讀取，完成新設定時再補存 Group。只有完整正規化站台相同，包含協定、連接埠與部署子路徑，才可沿用已儲存的 PAT。上次 Group 與 Repo 須同時符合站台及已驗證帳號，且仍在 API 清單中，才加上標示。
- 從目前看板開啟或啟動 Issue 時，依站台、帳號、Repo 和看板保存 IID。MR 依站台、帳號和 Repo 保存 IID。重開工作區時恢復看板，並在清單載到所存項目時標示上次選擇。Issue 開啟與啟動使用既有入口，偏好儲存失敗會另行提示。
- 持工作區鎖先寫新 PAT 到 SecretStorage，再更新 Memento。成功後同步採用新設定並刷新 IssueTree，接著清理舊 PAT。更新失敗時維持舊設定快照並回復 Memento，確認回復後才清理新 PAT。回復也失敗時保留兩份 PAT 並回報。Issue 卡片與 MR 選單使用設定識別，跨非同步操作後重新核對，過期結果停止使用。 [VS Code Memento](https://github.com/microsoft/vscode/blob/1.100.0/src/vs/workbench/api/common/extHostMemento.ts#L36-L92)

#### 驗收與交付

- **AC-08** 驗證子群組、外部共享排除、Repo 身分、兩種分頁標頭、回跳頁、異常 Link、部署子路徑、權限錯誤、空清單、取消與換站 PAT。**AC-09** 驗證待辦與機密限制、跨頁 MR、fork 歸屬，以及 MR 選取只寫本機設定。**AC-10** 驗證兩個工作區獨立恢復、不同範圍的相同 ID、舊版相容、Memento 回復、舊卡片與延遲 MR 回應。
- 允許變更 `vscode-extension/src/extension.ts`、`vscode-extension/src/gitlab.ts`、`vscode-extension/package.json`、`vscode-extension/README.md`、`vscode-extension/test/gitlab.test.cjs`、`vscode-extension/test/extension.test.cjs`、`harness/PLAN.md` 及 `harness/build-log.md`。
- 核准後附加 `TASK-07`，記錄核准版本、Git 基準和原有變更，預覽允許路徑。先觀察新增回歸測試在舊版的失敗，再執行 `npm.cmd test`、`git diff --check` 及成對路徑參數的 `harness/validate_harness.py`。若既有 Junction 測試再遇到沙箱 `EPERM`，以一般 Windows 權限單獨驗證。完成紀錄填入 `Candidate`、`Command`、`Result` 和 `Evidence`，並再次執行驗證器。實機唯讀驗證依測試環境授權執行，未執行時記錄。 [階段交付程序](PROMPTS.md#prepare)

## TASK-08 / REQ-11、REQ-12、REQ-13 / AC-11、AC-12、AC-13

使用者於 2026-12-01 回覆「請開始執行」，核准通過兩輪獨立唯讀最終審查的 TASK-08 v2。基準為 `main` 的 `d94875aa184804211c741788d934c1fc5369721d`，原工作樹乾淨。

### Symphony VS Code 的 GitLab Group 工作台 v2

在受信任的 Windows 本機 VS Code 工作區，採用 **連線 GitLab → 選擇 Group → 選取 Issue 或 MR** 的流程。清單、搜尋、預覽及唯讀詳情比照 GitlabWorkSpace 的操作方式，採用 Symphony 自己的版面和 VS Code 主題。

#### 清單與詳情

- 「連線 GitLab」與「選擇 Group」各有原生入口。側欄「我的工作」分成 Issue 與 MR，顯示完整專案路徑及編號，提供搜尋、重新整理和工作台入口。保留既有 `issues` 檢視與 `configure`、`selectMr` 命令。`selectMr` 從 Group 清單選取並開啟詳情。
- Issue 預設為指派給自己的未結案項目，可切換全部及其他狀態，並依專案、標籤、里程碑或 Group Board 篩選。MR 預設為全部開啟中的項目，可切換「指定我為 Reviewer」「指派給我」及狀態。全部涵蓋 Group 與子群組中有權限讀取的未封存專案。
- 搜尋涵蓋已載入的標題、專案路徑與編號。點列項開啟詳情，Issue 另有快速預覽。詳情顯示描述原文、狀態與相關屬性，MR 也顯示來源與目標分支及 Draft。兩者皆可在 GitLab 開啟。窄版返回清單時保留搜尋、篩選、選取和捲動位置。

#### 資料與狀態

- 使用 GitLab CE 16.11.10 的 Group Issue 與 MR API，每頁最多 100 筆，沿用既有分頁驗證。以類型、專案 ID 和 IID 辨識項目。MR 依目標專案歸屬，涵蓋外部 fork 及來源已刪除的歷史 MR。依完整專案路徑確認 Group 歸屬並排除外部共享。開啟詳情或外部連結前核對項目及專案身分，再組成 GitLab 網址。
- 里程碑與 Group Board 按需讀取。Group Board 透過 REST 取得名單、GraphQL 分頁取得可見欄位的實際成員，再依全域 Issue ID 比對。清單標示部分結果。讀取失敗時保留已確認的資料，可續載、重試或清除篩選。
- 側欄、Quick Pick 與工作台共用分頁及 60 秒快取。依工作區、正規化站台、帳號及 Group ID 保存篩選和選取。恢復 Group 時核對最新路徑，改名後重新讀取並保留偏好。切換或刷新時以請求世代淘汰舊結果，詳情和操作另核對當前選取。Webview 使用本機資源與 CSP，以文字節點呈現 GitLab 內容。擴充套件主機驗證訊息和列項，PAT 由 SecretStorage 管理。

#### 執行與升級

- 將登入與專案看板設定拆開保存。遷移舊連線、看板及已保存的 Group。舊設定缺 Group 時，登入狀態可直接用於選 Group。舊選取在確認帳號及專案歸屬後轉入。新 PAT 先寫入，設定保存成功後才採用並清理舊 PAT。儲存失敗時保留原連線並回復設定，回復結果不明時保留兩份憑證。
- Issue 詳情的「執行 Symphony」自動帶入所屬專案。首次才選專案看板及待辦、處理中、待審欄位，詳情也提供重設入口。啟動前核對專案 ID、路徑及 Git URL，確認專案未封存、Issue 開啟且明確為非機密、卡片只在待辦欄位，並再次核對 Group、帳號及選取。接續既有人工核准、Workpad 和 Draft MR。確認卡片移動後使清單快取失效，保留選取。
- 歷史執行依 `run.settings` 使用原站台、帳號、專案及看板。符合既有續行條件時，可套用同專案、同路徑和同看板修正後的欄位。

#### 驗收與交付

- **AC-11** 驗證子群組、跨專案同號、fork、來源已刪除的 MR、外部共享排除、Group 改名、分頁以及切換帳號、篩選和手動刷新時的過期回應。
- **AC-12** 在 `vscode-extension` 執行 `node .\test\gitlab-fixture.cjs`，以回環介面的臨時連接埠、假 PAT 和暫存工作區進行 F5 驗收。涵蓋選 Group、兩種清單、搜尋、篩選、預覽及詳情、重開、鍵盤、窄版及高對比。自動驗證看板實際成員和 Webview 對過期或未載入項目的拒絕。
- **AC-13** 驗證舊設定遷移與回復、專案看板重設、啟動資格、選取途中切換，以及歷史執行依原設定重試與核准。
- 路徑為 `vscode-extension` 的 `src/{extension,gitlab,workItems,workbench}.ts`、`media/workbench.{js,css}`、`package.json`、`README.md`、`test/{gitlab.test,extension.test,gitlab-fixture}.cjs`，以及 `harness/{PLAN.md,context/phase-08.md,build-log.md}`。
- 記錄回歸測試和 `npm.cmd test`、`git diff --check`、`python -B harness/validate_harness.py --repo .` 路徑及交付驗證。基準 187 項中 186 項通過，1 項遇 Windows 沙箱 junction `EPERM`，交付時單獨核對。真實 GitLab 寫入、提交、推送及部署各自取得授權。
