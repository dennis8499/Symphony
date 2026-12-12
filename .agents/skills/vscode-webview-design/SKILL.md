---
name: vscode-webview-design
description: 設計或重構 VS Code Extension Webview View / Webview Panel UI，包括聊天介面、表單、Dashboard、Design Tokens、Codicons、responsive sidebar、VSCode Elements 使用方式。
---

# VS Code Webview UX / Design System

## 設計步驟

1. 先檢查 Webview 是否必要（官方規範：只有原生 API 不夠時才使用）。
2. 建立資訊層次：1 個主要操作、低干擾的次要操作、明確 loading/empty/error/offline/success 狀態。
3. 顏色優先使用 `--vscode-*` theme CSS variables：背景、前景、邊界、focus、button、input；字型用 `--vscode-font-family`、`--vscode-font-size`。詳見 `references/design-tokens.md`。
4. 需要 icon 時優先用 VS Code Codicons（隨 extension 打包本地資產，不依賴 CDN）；缺圖示時改用文字 label。
5. 必須支援 VS Code 寬度狹窄的 Sidebar：在 240px～320px 仍可操作；避免固定寬度、橫向卷軸、過深 nested panes。
6. 所有可操作元件清楚標籤；採用最小動態效果，遵守 prefers-reduced-motion。
7. 在 Light、Dark、High Contrast、長中文/英文、鍵盤、125%+ zoom 下驗收。

## 元件選擇

- HTML5 原生標準元件可用就先用：`button`、`input`、`textarea`、`label`、`dialog`（視操作需求）。
- 需要可重用的複雜 Web Component 時，可選用社群 `@vscode-elements/elements`（不是 Microsoft 官方元件）。從 npm 建置為本地資產，不使用 CDN 或遠端 script。
- 若使用 React/Vue，依既有工具鏈打包，確保 CSP、localResourceRoots 與 asset URL 正確。
- 新專案不採用已封存的 `@vscode/webview-ui-toolkit`。

## UI 設計檢核

- Focus 是可見的；hover 不能成為唯一的功能入口。
- 通知不淹沒編輯器；Error 清楚說明下一步；主按鈕文案是動詞。
- Chat timeline 使用 `aria-live=polite` 或合適的可訪問摘要，避免逐字串流持續刷屏；提供暫停 / 停止與複製。
- 輸入框在短側欄能看清內容；訊息文字用 `textContent`，不可用不可信 HTML 模板。

## 參考

- https://code.visualstudio.com/api/ux-guidelines/webviews
- https://code.visualstudio.com/api/references/theme-color
- https://code.visualstudio.com/api/references/icons-in-labels
- https://github.com/vscode-elements/elements
