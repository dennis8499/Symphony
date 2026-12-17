# Symphony for GitLab 0.3.2 驗收紀錄

驗收日期：2026-12-17。受測來源為 `1175fa7` 加上本次文件與測試修正。驗收限於本機 Windows x64 環境。

## 驗收環境

| 項目 | 版本 |
| --- | --- |
| VS Code | 1.151.0 |
| Node.js / npm | 24.21.0 / 12.0.2 |
| Git | 2.56.1.windows.2 |
| Codex CLI | 0.178.0 |
| Docker | 29.10.2 |

## 驗證結果

| 驗證 | 結果 |
| --- | --- |
| `npm.cmd run verify` | TypeScript、esbuild、154 項主測試全數通過，0 失敗、0 略過；同步及核心基準通過。 |
| `npm.cmd run test:dashboard` | Chrome 在 1024、320、240、640 px 案例通過；包含深色、高對比、200% 縮放、分頁、執行目錄與注入檢查。 |
| `npm.cmd run test:extension` | 隔離 VS Code 設定檔啟用擴充功能並通過 Extension Host 驗收。 |
| `npm.cmd run test:codex:live` | 3 項通過：本機模擬服務單回合、互動續回合、隔離 PowerShell 中文寫檔。 |
| `npm.cmd run package` | 成功封裝 0.3.2 VSIX，共 38 個項目，451.74 KB。SHA-256：`0bd40a498cc451369b66ad1988c0c61c5384a0da6dbe817bceb80b0b1808ed0a`。 |
| `npm.cmd run test:vsix` | 以隔離設定檔安裝封裝產物並通過；核對所有 46 個貢獻命令、設定、內附工作流程與核心模組。 |
| `npm.cmd run test:gitlab:container` | 本機 GitLab CE 16.11.10 隔離案例 2/2 通過，0 失敗、0 略過；驗證群組角色、派送、固定審查、人工確認、單一 Draft MR 與核對。暫存容器已清除。 |

命令靜態盤點確認 46 個貢獻命令皆有處理器，6 個檢視畫面及 3 個設定皆已宣告。安裝版測試現以套件 manifest 驗證完整命令清單。

## 本次發現與修正

- README 的標題及安裝檔名仍是 0.3.1，已更新為 0.3.2。
- VSIX 測試將版本固定寫成 0.3.0，已改為與目前套件 manifest 比對，並擴大為檢查全部貢獻命令。
- 首次 `verify` 暴露一項過期管理權測試：目前實作會在管理鎖仍可探測時回報 `other`，只有鎖通道也無法確認時才回報 `unknown`。已將這兩種情況分開驗收；未修改管理權產品邏輯。針對性測試 2/2 通過，之後完整 `verify` 154/154 通過。

## 驗收界線

- 整合測試使用本機 Codex CLI 與迴圈位址模擬服務，沒有呼叫付費模型；GitLab 使用拋棄式本機容器，沒有連接正式或共用伺服器。
- 未在 macOS、Linux、最低相容版本 VS Code 1.100 或螢幕閱讀器上驗收。
- 真實 GitLab SaaS、企業 SSO/組織政策、實際額度，以及第三方 MCP、Apps、Plugins 與子 Agent 行為仍依部署環境而定。
