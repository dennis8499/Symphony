# Symphony GitLab Board

在 VS Code 選擇 GitLab CE 16.11.10 的 Group，瀏覽群組及子群組的 Issue 和 MR。從待辦 Issue 啟動 Symphony 時，擴充套件會固定基準提交，讓 Codex 在隔離 Repo 唯讀規劃。操作者核准並審查每個階段，最後核准將已驗證的單一提交交付 Draft MR。

## 安裝與設定

1. 在 Windows 桌面版 VS Code 1.100 以上，使用「從 VSIX 安裝」載入擴充套件，並開啟受信任的本機資料夾。
2. 在 **Symphony GitLab Board** 側欄選 **連線 GitLab**，輸入站台網址及具 `api` 範圍的 Personal Access Token。權杖保存在 VS Code SecretStorage，同一站台可沿用或更換權杖。
3. 選 **選擇 Group**。側欄 **我的工作** 會列出該 Group 及子群組中可讀的 Issue 和 MR。點項目可開啟詳情。
4. 執行 Symphony 前，安裝 Git for Windows 2.32 以上，設定 Git 提交者姓名及電子郵件。準備具 App Server 介面的原生 Codex CLI 0.170.0 以上，完成登入和 Windows 沙箱設定。可在 **執行紀錄** 選 **選擇 Codex CLI**，或在首次執行時指定。
5. 在目標倉庫的預設分支提交 `WORKFLOW.md`。可在 VS Code 工作區以 `symphonyGitLabBoard.workflowPath` 指定同一提交中的倉庫相對路徑。執行與交付須有移動 Issue、推送功能分支及建立 MR 的權限。

站台網址可使用 HTTP 或 HTTPS，也可含連接埠和部署子路徑，例如 `https://gitlab.example.com` 或 `http://gitlab.example.test:8929/gitlab`。GitLab 公告的專案 Git 網址須符合所填站台及協定。HTTP 會以未加密的連線傳送權杖。

HTTPS 自管站台若使用內部 CA，請讓 VS Code Extension Host 和 Git 信任該 CA。可在啟動 VS Code 前設定 `NODE_EXTRA_CA_CERTS`。Git 使用 Schannel 時可將 CA 加入 Windows 信任庫，使用 OpenSSL 時可設定站台的 `http.sslCAInfo`。

## Group 工作台

- **我的工作** 的標題列可切換 Group、搜尋已載入的工作項目、重新整理或開啟工作台。側欄及工作台共用已載入的頁面。「部分結果」時可按 **載入更多**。請求失敗時可重試。
- **Issue** 預設顯示指派給自己且未結案的項目，可切換 Group 全部及其他狀態，或依專案、標籤、里程碑與 Group Board 篩選。看板與里程碑選項按需載入。點列項開啟詳情，旁邊的 **快速預覽** 可先查看內容。
- **Merge Request** 預設顯示 Group 中全部開啟的 MR，可切換狀態及 **指定我為 Reviewer** 或 **指派給我**。選取後可查看來源分支、目標分支、狀態及描述。也可從命令面板使用 **選擇 Merge Request**。
- 清單包含可讀且未封存的專案。重開同一 VS Code 工作區會恢復 Group、篩選和上次選取。已設定舊版看板的工作區會帶入連線及專案看板。舊設定若尚未記住 Group，可直接使用現有帳號選取。

## 目標倉庫的工作流程

正文是嚴格的 Liquid 範本，可使用正規化的 `issue` 與 `attempt`。首次規劃的 `attempt` 為 `null`，後續新 worker 從 `1` 遞增。工作流程讀自固定提交，支援選用的 YAML front matter 對應表。Windows 啟動、看板設定、沙箱與核准由 Extension 管理。自動輪詢、動態重載與 hooks 由服務端實作處理。

~~~markdown
處理 GitLab Issue {{ issue.identifier }} · {{ issue.title }}

{{ issue.description }}

{% if attempt %}
這是第 {{ attempt }} 次續行。先檢查現有變更及先前驗證紀錄。
{% endif %}

遵循倉庫的 AGENTS.md，並以 Issue 驗收條件規劃及驗證。
~~~

## 執行與審查

- 在 **執行紀錄** 選 **設定本機驗證命令**，設定整體交付必跑的工作區檢查。格式為 JSON 參數陣列，例如 `[["node","--test"]]`。Windows npm 腳本可輸入 `[["cmd.exe","/d","/c","npm.cmd test"]]`。請預先備妥測試所需的本機工具與依賴。
- 在待辦 Issue 的詳情按 **執行 Symphony**。首次從該專案執行時，選擇專案看板及待辦、處理中和待審欄位。待辦可用 `Open` 或標籤欄位，處理中與待審各使用不同的標籤欄位。可從詳情用 **設定專案執行看板** 修正。
- 從執行紀錄查看唯讀計畫，選 **審查與核准** 核准一個階段及命令。首階段會另行詢問是否移入處理中，並建立或更新同一則 `Codex Workpad`。機密 Issue 可從詳情到 GitLab 處理。重試與核准以執行紀錄保留的帳號、專案及看板為準。
- Extension 先驗證 Green。如果核准的階段包含重構，會在 Green 通過後才重構，再執行同一組檢查。階段驗證後選 **開啟變更** 查看固定 Git tree 的差異，並在執行紀錄核對實測結果。接受後停在下一階段，退回後可修正並重新核准。
- Red 請宣告 Git 快照可保存的一般測試檔、測試資料與設定檔。Extension 會比對快照和工作目錄中的檔案內容。若宣告的目錄有 Git 忽略的檔案，可在重新規劃時指定實際使用的檔案。
- 最終階段也會執行整體工作區與 Issue 驗收檢查。只有驗收適用且工作區沒有必跑命令時，才選 **只做 Git 差異檢查**。
- 在 **待核准交付** 審查同一候選和驗證結果。核准後 Extension 推送至 `symphony/issue-<iid>-<run-id>`，建立或接續 `Draft: Symphony #<iid>`，同步精簡驗證並移到待審。人在 GitLab 查看 CI 結果並決定是否合併。
- 計畫、審查與實測證據留在 VS Code。命令及 Issue 輸入快照由 SecretStorage 保存。交付時會保留最後查詢時的人工文字，並重新核對寫入結果。GitLab 的查詢、寫入是個別請求，其間可能有外部變更。

## 中斷與重試

執行紀錄可開啟已就緒的工作目錄、差異、進度和已建立的 MR。Checkout 中斷時，重試會從同一基準提交建立新工作目錄，並保留先前的目錄。本機驗證可在任何交付階段取消，再從原階段接續。驗證失敗後可編輯命令並重新驗證。

補上或修正固定基準缺少的工作流程後，若實作與 GitLab 寫入均尚未開始，可在 **審查與核准** 選 **從最新基準另開執行**。重開 VS Code 會保留待核准狀態。有提交的中斷執行以原 SHA 重驗，並在新證據就緒後要求交付核准。

重試會核對 Issue、遠端分支、Draft MR 與 Workpad。遇到結果不明的建立請求時，確認重送後，擴充套件會再次查重並重新核對 GitLab 狀態。欄位設定已修正時，仍在準備且尚未寫入 GitLab 的執行可套用新設定。

待確認的 MR 編號已無法讀取時，擴充套件會依原專案與分支查找可接續的 Draft MR。查無候選時，請先在 GitLab 確認，再同意重送。

舊版執行紀錄仍可查閱。有提交的未完成執行可核准重驗原 SHA，再核准接續交付。尚未提交的執行會先檢查工作流程及現有差異。缺工作流程且已有 GitLab 寫入時，從執行紀錄開啟隔離 Repo 與 GitLab 接手。Issue 回到待辦且先前寫入已確認後可從新基準另開執行。

## 開發與封裝

使用 Node.js 22 以上。在 VS Code 開啟此資料夾，執行下列指令後按 F5，即可開啟 Extension Development Host。

~~~powershell
npm.cmd ci
npm.cmd test
npx.cmd --yes @vscode/vsce@3.6.2 package --allow-missing-repository
~~~

封裝檔為 `symphony-gitlab-board-0.1.3.vsix`。

要用測試資料驗收工作台，在擴充套件目錄執行 `node .\test\gitlab-fixture.cjs`。終端會顯示回環站台網址及假 PAT。在 Extension Development Host 開啟受信任的暫存資料夾，輸入這組連線資料並選 **team**。可查看含同號 Issue 的直接專案和子群組專案、Group Board 篩選及跨 fork 的 MR。
