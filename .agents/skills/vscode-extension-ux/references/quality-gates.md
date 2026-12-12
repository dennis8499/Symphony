# Acceptance Gates（如未實測請標記 NOT TESTED）

| Gate | 驗收標準 |
| --- | --- |
| UX-01 | 原生 API 與 Webview 選型說明合理 |
| UX-02 | 工作區、Repo、Session 可追溯且不交叉 |
| UX-03 | 提供 Empty/Loading/Success/Error/Offline/Cancelled 狀態 |
| UX-04 | Sidebar 狹窄可使用，沒有水平卷軸 |
| UX-05 | Light / Dark / High Contrast 色彩、文字辨識正常 |
| UX-06 | 全鍵盤操作可完成主要任務，focus ring 清楚 |
| UX-07 | ARIA label、live region、對話框焦點正確 |
| SEC-01 | Webview 啟用 restrictive CSP 且資源範圍受限 |
| SEC-02 | 所有 postMessage 在 Host 端驗證，字串安全渲染 |
| SEC-03 | Secrets 不進 Webview、不被記錄 |
| SEC-04 | Workspace Trust 與危險操作 Approval 已處理 |
| QA-01 | `npm run compile` / 專案主要測試通過 |
| QA-02 | F5 Extension Development Host 可執行 |
| QA-03 | dispose/reload/切換 Workspace/斷線流程驗證 |

以上是檢查清單，不代表已自動通過。可搭配 `vscode-ux-review` Skill 逐項回報。
