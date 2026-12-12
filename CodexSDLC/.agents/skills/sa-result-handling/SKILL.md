---
name: sa-result-handling
version: 1.2.0
description: ② orchestrator 收到 sa-analyst 回傳後怎麼接。用於：sa-analyst 回 blocked（要 live DB、需求還很空、來源待確認、架構變更、品質屬性缺口）或 partial 時的重新委派；sa-analyst 讀不到檔、指令跑不起來時
---

# sa-analyst 回來之後

**這裡每一條都是「下一次委派要帶什麼」。** 帶漏了不會報錯，只會讓下一個 `sa-analyst` 從頭重讀整個 repo，或讓你在沒有批准的情況下往前走。

## 回 `blocked`

- **說需要 live DB** → **你先取得使用者批准，然後自己查** —— 載入 skill `db-introspection`，照它的規則做唯讀盤點，結果落成 `bdd-docs/{feature-id}/evidence/db-*.md`，再把那個 path 補進 handoff 重新委派。**沒有使用者的明確批准，一次查詢都不能發**；skill 那三條「立刻落檔、一次一物件、寫入前先遮蔽」不是建議。
- **說需求還很空** → 回 ① 起草。
- **說有「來源待確認」** → 回 ① 問來源。
- 後兩種的現況它都已經寫進 `current-state.md`，回 ① 時直接用，**不要再委派一次 `survey`**。
- **「風險與待確認」有 `架構變更：`**（`analyze`，或 `implementer`／`reviewer` 的回報）→ 照 skill `system-design` 的「架構變更」先問使用者，**不得自己挑一個做法繞過那份 ADR**。
- **`mode: architect` 說有 `品質屬性缺口：`** → 回系統入口的 S2 問那幾題，答完寫進 `system-brief.md`，再委派（帶 `options.md` 的 path）。

## 中途停下（`blocked`／`partial`）

- 分析會落在 `bdd-docs/{feature-id}/analysis.md`。**重新委派時把那個 path 一起帶上**，否則下一個 `sa-analyst` 會從頭重讀整個 repo。
- 回 `partial` 而「風險與待確認」沒有要問人的問題 → 不問，直接再委派一次；**第二次 `partial` 才問**（skill `interruption-recovery`）。

## 它讀不到檔、指令跑不起來

這不是它的判斷，是**它的環境壞了**（沙箱、權限、路徑）—— 換一份 handoff 再 spawn，撞到的是同一面牆。而你自己讀得到，**不代表該由你接手**：

- **你做的 ② 少了只有它會做的幾件事** —— 資料來源與「欄位存哪」逐項對到來源、讀 `guidelines/`（做法的「規範」那一行）、分辨被註解掉的舊規則、先讀 `project-map.md` 再查。這些漏了，③ 的選項照樣看起來完整，使用者核准的卻是一份沒對過的分析。
- **它的檔你不寫。** `analysis.md` 與 `project-map.md` 只有 `sa-analyst` 寫：下一個 `sa-analyst` 會把它們當「上次已經查過的」採信 —— 你代做的盤點寫進去，就以查證過的身分活到下一個需求。`project-map.md` 這次沒更新沒關係，下一次成功的 ② 會補上；寫錯的那一份不會自己消失。

所以：

1. 把它回報的錯誤**原樣**講給使用者：哪個工具、讀的是哪個 path、第一行錯誤訊息。連同已經做到哪裡（① 的決議在 `spec.md`）。
2. 再 spawn 之前，寫得出「這次差在哪」（他改了沙箱或權限設定、換了啟動方式）才重試；寫不出來就不要重試。
3. 問使用者：
   - **修好環境再重跑 ②（建議）** —— 理由：上面那幾件事只有它會做，地圖也只有它會更新。
   - **由你縮小範圍代做** —— 選項裡明講少了哪幾件（上面那幾件；這次不更新地圖，下一個需求的 ② 從頭查）。
   - **暫停**。
4. 他選了代做：分析寫進 `spec.md`（做法、改動範圍），**不寫 `analysis.md`、`project-map.md`**；⑥ 的殘留風險加一行「② 由 orchestrator 代做：{少了的那幾件}」。
