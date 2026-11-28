# Symphony GitLab Board

從 VS Code 選取 GitLab CE 16.11.10 專案看板上的待辦 Issue。Symphony 會建立隔離 Repo，使用本機 Codex App Server 實作及驗證。驗證通過後，它會推送該次提交、建立 Draft MR，並把 Issue 移至待人工審查。

## 安裝與設定

1. 在 Windows 桌面版 VS Code 1.100 以上，使用「從 VSIX 安裝」載入擴充套件，並開啟受信任的本機資料夾。
2. 安裝 Git for Windows 2.32 以上並設定 Git 提交者姓名及電子郵件。準備具 App Server 介面的原生 Codex CLI 0.170.0 以上，完成 Codex 登入和 Windows 沙箱設定。
3. 在 **Symphony GitLab Board** 側欄選擇 **設定 GitLab 看板**。輸入 HTTPS 網址、專案 ID 或完整路徑，以及範圍為 `api` 的 Personal Access Token。帳號須能移動 Issue、推送功能分支及建立 MR。權杖保存在 VS Code SecretStorage。
4. 選擇專案看板和三個欄位。待辦可使用 `Open` 或標籤欄位，處理中及待審各使用一個不同的標籤欄位。
5. 在 **執行紀錄** 選擇 **選擇 Codex CLI**，指定已登入的原生 `codex.exe`。也可在首次執行時選擇。

自管站台若使用內部 CA，請讓 VS Code Extension Host 和 Git 信任該 CA。可在啟動 VS Code 前設定 `NODE_EXTRA_CA_CERTS`。Git 使用 Schannel 時可將 CA 加入 Windows 信任庫，使用 OpenSSL 時可設定站台的 `http.sslCAInfo`。

## 執行與審查

- 在 **執行紀錄** 選 **設定本機驗證命令**，設定每次執行都要通過的工作區檢查。輸入 JSON 參數陣列，例如 `[["node","--test"]]`。Windows 的 npm 腳本可輸入 `[["cmd.exe","/d","/c","npm.cmd test"]]`。
- 在待辦卡片按 **執行 Symphony**，對照 Issue 驗收要求確認並補充命令。只有專案和 Issue 的驗收皆適用時，才選 **只做 Git 差異檢查**。機密 Issue 可點選卡片到 GitLab 處理。
- 工作區必跑命令或 Issue 驗收內容變更後，重試時須重新核可。已有提交時，擴充套件會驗證原提交並補齊 GitLab 上的最新驗證結果。
- Issue 補充命令會保留在個別執行紀錄的 SecretStorage 設定中。與工作區必跑命令重疊時只執行一次。日後從工作區設定移除時，仍會在該 Issue 的確認畫面預填。
- 擴充套件固定基準提交，按看板欄位 ID 將 Issue 移至處理中，並更新同一則 `Codex Workpad`。Codex 實作完成後，擴充套件在隔離 Repo 的本機沙箱執行已核可命令，以退出碼和 Git tree 判定結果。請先準備本機需要的工具與相依套件。
- 命令參數保存在 VS Code SecretStorage。詳閱實作摘要可開啟本機執行紀錄。Workpad 與 Draft MR 列出 Issue 連結、提交 SHA 和驗證結果。
- 通過本機驗證後，擴充套件將提交推送至 `symphony/issue-<iid>-<run-id>`，建立標題為 `Draft: Symphony #<iid>` 的 MR。確認 MR 與來源分支對應同一已驗證提交後，才同步驗證結果並將 Issue 移到待審。審查者在 MR 查看 GitLab CI 結果，並決定是否合併。
- 交付寫入前會重新核對 Issue、指定的看板欄位與相關資源。更新時只替換驗證區塊，保留查詢回傳的人工文字。GitLab 的查詢與寫入各自執行，其間仍可能有外部變更。寫入後會再核對結果，發現狀態不符時可從執行紀錄重試。

## 中斷與重試

執行紀錄可開啟已就緒的工作目錄、差異、進度和已建立的 MR。Checkout 中斷時，重試會從同一基準提交建立新工作目錄，並保留先前的目錄。本機驗證可在任何交付階段取消，再從原階段接續。驗證失敗後可編輯命令並重新驗證。

重試會核對 Issue、遠端分支、Draft MR 與 Workpad。遇到結果不明的建立請求時，確認重送後，擴充套件會再次查重並重新核對 GitLab 狀態。欄位設定已修正時，仍在準備且尚未寫入 GitLab 的執行可套用新設定。

待確認的 MR 編號已無法讀取時，擴充套件會依原專案與分支查找可接續的 Draft MR。查無候選時，請先在 GitLab 確認，再同意重送。

從 0.1.0 或 0.1.1 升級時，工作區驗證命令會在首次讀取時轉換為有版本的 SecretStorage 設定。已完成的執行可查閱。舊版未完成的執行在接續交付前須重新核可與驗證，已有提交時使用原 SHA。執行紀錄若提示舊版驗證文字仍留在 MR 或 Workpad，請在 GitLab 核對該段文字。

## 開發與封裝

使用 Node.js 22 以上。在 VS Code 開啟此資料夾，執行下列指令後按 F5，即可開啟 Extension Development Host。

~~~powershell
npm.cmd ci
npm.cmd test
npx.cmd --yes @vscode/vsce@3.6.2 package --no-dependencies --allow-missing-repository
~~~

封裝檔為 `symphony-gitlab-board-0.1.3.vsix`。
