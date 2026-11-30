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
