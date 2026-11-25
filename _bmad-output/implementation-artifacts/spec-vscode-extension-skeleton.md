---
title: 'Symphony GitLab 的 VS Code 擴充套件骨架'
type: 'feature'
created: '2026-11-25'
status: 'done'
route: 'oneshot'
review_loop_iteration: 0
context: []
---

<frozen-after-approval reason="使用者已確認首期範圍">

## Intent

目前 Repo 尚無 VS Code 擴充套件。首期建立可編譯、可在 VS Code 手動啟動的骨架，讓使用者從命令面板執行 `Symphony GitLab 啟動檢查` 並看到 `Symphony GitLab 已啟動`。

交付 `vscode-extension/` 的 TypeScript 原始碼、鎖定相依版本的 npm 專案、F5 除錯設定與繁中 README。以 Windows 驗證乾淨安裝、編譯與空白 Extension Development Host 內的命令。GitLab CE 16.11.10 為後續整合的相容目標。

</frozen-after-approval>

## Implementation Notes

- 擴充套件採 TypeScript，manifest 宣告 VS Code 1.100.0 為最低版本，型別套件與其一致。F5 使用開發工作區路徑，載入已編譯的 CommonJS 入口。
- 在 Windows 從乾淨目錄使用官方 npm 套件快取完成 `npm.cmd ci`，並成功執行 `npm.cmd run compile`。
- 使用 VS Code 1.147.0 及 F5 設定中的擴充套件路徑啟動空白 Extension Development Host。測試透過 VS Code 命令 API 執行命令，確認擴充套件從未啟用轉為啟用。另以模擬 VS Code API 驗證通知文字與命令註冊。
- GitLab CE 16.11.10 的實機檢查屬後續整合驗收，該步驟需要測試站台與 Access Token。

## Review Triage Log

- F5 自動編譯為低影響建議。首期驗收順序已規定先編譯，README 明列修改後的重編步驟。
- 乾淨安裝、編譯與開發主機的結果已記錄在實作紀錄。
- README 已標明 manifest 的最低 VS Code 版本與實際驗證版本。
- README 已補上 GitLab `/user` 查詢的 `PRIVATE-TOKEN` 請求標頭。
