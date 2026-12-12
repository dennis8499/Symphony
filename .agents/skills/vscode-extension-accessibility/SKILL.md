---
name: vscode-extension-accessibility
description: 審核第三方 VS Code Extension 的 Sidebar、Tree View、Webview、表單、Chat UI 的鍵盤可操作性、Focus、ARIA、Screen Reader、高對比及狀態回饋。
---

# 第三方 VS Code Extension 可及性

此 Skill 已根據 **公開 Extension API** 改寫。Microsoft `microsoft/vscode` 中的內部 Accessibility Help Dialog / Accessible View 實作範例依賴未公開的 `src/vs/*` 介面，不能直接複製到第三方 Extension。

## 必備要求

- Tab / Shift+Tab 順序合理、Enter / Space 可啟動、Escape 可取消或關閉、焦點不遺失；modal 關閉還原焦點。
- 所有表單用 `<label for>` 或合適的 `aria-label`，錯誤訊息連結 `aria-describedby`。
- 明確 focus-visible ring，且在 High Contrast / High Contrast Light 下可辨識。
- 使用原生 `TreeView` 可借助 VS Code 既有的鍵盤與 Screen Reader 行為，不要無必要自製 tree aria roles。
- 在 Webview 中保持正確 HTML 語意；對非急迫結果使用 `aria-live=polite`；不要讓串流 token 持續讀屏。
- 長時間操作提供進度、停止與完成狀態；有色彩狀態時一定同時有文字 / icon / accessible label。
- 敬重 reduced motion、系統 font scale / zoom；不能只靠 hover。

## 可測試的驗收

1. 僅用鍵盤完成：開啟 View → 選 Repo → 發送內容 → 查看結果 → 關閉／回到編輯器。
2. 以 Windows NVDA 或可用 Screen Reader 檢查 label、角色、狀態與訊息順序。
3. Light / Dark / High Contrast 與 200% zoom：文字可讀、焦點可見、無橫向溢出。
4. 空白、Loading、Error、離線、Approval、按鈕 disabled 的狀態均能以文字辨識。

參考：https://code.visualstudio.com/api/ux-guidelines/accessibility
