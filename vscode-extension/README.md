# Symphony GitLab

以 [OpenAI Symphony 規格](https://github.com/openai/symphony/blob/main/SPEC.md) 為設計參考的 VS Code 擴充套件。首期提供手動啟動檢查，GitLab 整合以 CE 16.11.10 為相容目標。

## 開發環境

擴充套件 manifest 的最低 VS Code 版本為 1.100.0。首期在 Windows 上使用 VS Code 1.147.0、Node.js 24.21.0 與 npm 12.0.2 驗證。

## 啟動檢查

1. 在 VS Code 開啟 `vscode-extension/` 資料夾作為開發工作區。
2. 從該目錄安裝開發依賴並編譯。

   ```powershell
   npm.cmd ci
   npm.cmd run compile
   ```

3. 按 **F5**，使用「啟動 Symphony GitLab 擴充套件」設定開啟 Extension Development Host。
4. 在新視窗按 **Ctrl+Shift+P**，選擇 **Symphony GitLab 啟動檢查**。預期看到「Symphony GitLab 已啟動」。

修改 TypeScript 後，重新編譯並重新啟動除錯。啟動檢查可在空白視窗執行，也可在取得 GitLab 站台憑證前驗收。

## GitLab 相容性驗證

取得測試站台後，從部署資訊確認版本為 GitLab CE 16.11.10，再以站台網址呼叫 `GET /api/v4/user`。在 `PRIVATE-TOKEN` 請求標頭提供具 `read_api` 權限的 Access Token。預期回傳 HTTP `200` 與該 Token 對應的帳號。測試憑證由操作者在本機提供。各功能使用的 API 將按功能驗收。 [GitLab CE 16.11.10 Users API](https://raw.githubusercontent.com/gitlabhq/gitlabhq/v16.11.10/doc/api/users.md)
