---
name: vscode-ux-review
description: 在開發完成或 Pull Request 審查 VS Code Extension UI/UX 時，提供可追溯的架構、設計一致性、安全性、無障礙、效能與回歸測試驗收報告。
---

# Extension UI/UX 驗收與 PR 審查

## Review steps

1. 列出修改的 UI 表面、所影響 commands/views/menus/webviews、對應 package.json contribution 與有無過度使用 Webview。
2. 使用 `references/quality-gates.md` 對以下面向逐項標註 `PASS`、`FAIL`、`NOT TESTED`、`N/A`：
   - 原生一致性、清晰任務流、狀態完整性
   - Theme tokens / Light / Dark / High Contrast / Narrow Sidebar
   - 鍵盤、Focus、ARIA、Screen Reader
   - CSP / message validation / secret handling / workspace trust
   - 多根工作區與 Repo 隔離、失連線 / reload / dispose
   - Compile、Lint、Tests、手動啟動 Extension Development Host
3. 優先列出可重現的 P0/P1/P2 問題與受影響的檔案及修正方向；不要給出未測過的 PASS。
4. 若缺乏測試環境，明確說明限制；勿以主觀觀感取代可操作的測試。

## 輸出範本

| 類別 | 結果 | 證據/位置 | 建議 |
| --- | --- | --- | --- |
| 原生 View 選型 | PASS/FAIL | ... | ... |
| Webview CSP | PASS/FAIL | ... | ... |
| 鍵盤 / ARIA | PASS/FAIL | ... | ... |
| 多 Repo 隔離 | PASS/FAIL | ... | ... |
| 程式編譯和測試 | PASS/FAIL/NOT TESTED | ... | ... |

最後給出合併判定：`Ready` / `Needs changes` / `Blocked`，說明原因。
