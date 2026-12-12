# VS Code Theme Token 範例（非完整列表）

```css
:root {
  color-scheme: light dark;
  font-family: var(--vscode-font-family);
  font-size: var(--vscode-font-size);
  color: var(--vscode-foreground);
  background: var(--vscode-editor-background);
}
button.primary {
  background: var(--vscode-button-background);
  color: var(--vscode-button-foreground);
}
button.primary:hover { background: var(--vscode-button-hoverBackground); }
input, textarea {
  background: var(--vscode-input-background);
  color: var(--vscode-input-foreground);
  border: 1px solid var(--vscode-input-border, var(--vscode-panel-border));
}
:focus-visible { outline: 2px solid var(--vscode-focusBorder); outline-offset: 2px; }
.panel { border-color: var(--vscode-panel-border); }
.error { color: var(--vscode-errorForeground); }
.secondary { color: var(--vscode-descriptionForeground); }
```

禁止把字體、背景、按鈕配色鎖定在某一種 Light/Dark 主題；High Contrast 不應只靠色彩。

官方 Token 完整表：https://code.visualstudio.com/api/references/theme-color
Codicons：https://code.visualstudio.com/api/references/icons-in-labels
