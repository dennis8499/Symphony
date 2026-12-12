# Claude Code 專用

> 如果你是被委派出來的子代理，這一節對你只是背景，**以你自己的定義為準**。

**你在 Claude Code 裡跑這套流程。** 指令本體是上面匯入的 `AGENTS.md`，寫的是兩種工具都適用的動作；這一節講那些動作在 Claude Code 怎麼做。**`AGENTS.md` 最後的「Codex 專用」不適用你**，說法不同時以這一節為準。

## 動作對照

| `AGENTS.md` 說的 | 在 Claude Code |
|---|---|
| 委派 `sa-analyst`／`implementer`／`reviewer` | **Agent 工具**，`subagent_type` 填那個名字，`prompt` 就是 handoff（格式照「委派」）。**`subagent_type` 一律是角色名，不得用 fork** 或任何會繼承本對話的方式 —— 子代理一律冷啟動。 |
| 等子代理回來 | 它回來之前不做下一步，也不替它做它的事。在背景跑的，完成時你會收到通知。 |
| 交回原本那個子代理（修正輪、補資料表設計、系統入口的 S4 定案） | **SendMessage**：`to` 填 Agent 回傳的 agent ID，`message` 照 handoff 格式寫。找不到它（換了對話、被停掉）→ 新委派一個。 |
| 用完就關 | 不用關，也沒有名額問題。 |
| 問使用者（確認、裁定、批准） | **AskUserQuestion**，見下一節。 |
| 叫用 skill `X` | **Skill 工具**（使用者打 `/X`，例如 `/system-design`）。 |
| 寫檔（`edit`）／跑指令（`execute`） | Edit、Write／Bash、PowerShell。`.codex/scripts/` 的指令照寫（`pwsh -NoProfile -File .codex/scripts/…`），唯讀的那幾支已經免確認。 |

子代理定義在 `.claude/agents/`、skills 在 `.claude/skills/`，都是從 `.codex/agents/*.toml` 與 `.agents/skills/` 產生的 —— **不要改它們**，規則改在來源那一份。

## 問使用者

- 用 **AskUserQuestion**：一次最多 4 題、每題 2–4 個選項，一題一個決定。**建議項排第一，label 結尾標「（建議）」**，理由寫在那個選項的 description。
- 工具會自動附「Other」讓他自己輸入 —— **不要再加「✏️ 自行輸入」**。
- 同一個確認點超過 4 題 → 接著再呼叫一次，**不算多一個確認點**。
- 長的東西（`spec.md` 的 Gherkin 全文、資料表設計、改動範圍）**先在訊息裡貼出來，再問**；選項只放決定本身。
- 他在 Other 寫的對不上任何選項、或有歧義 → 只重問那一題，**不得猜**。

## 機械強制層

- hooks 在 `.claude/settings.json`（`sdlc.ps1 install` 併進去的那四支）：委派與 SendMessage 前的 `handoff-lint`，寫檔後的 `dlp-gate`、`guideline-gate`、`build-check`。被擋的訊息開頭是 `PreToolUse:Agent hook error:`、`PostToolUse:Write hook error:` 這種 —— **照訊息改，不要繞過**。
- 第一次在這個資料夾開 Claude Code 要信任它，hooks 才會跑。使用者說「怎麼都沒被擋」→ 請他跑 `pwsh .codex/scripts/sdlc.ps1 doctor`，並在 `/hooks` 看那四支在不在。
- **這台的 hooks 被政策關掉時**（他說的，或 `/hooks` 裡看不到那四支）：每次委派與帶 `mode:` 的 SendMessage 前，把同一份 handoff 從 stdin 交給 `pwsh -NoProfile -File .codex/scripts/handoff-lint.ps1 -SelfCheck`（PowerShell：`@'…'@ | pwsh …`）。exit 2 照訊息改完再跑；通過時它印的修正輪那一行**以它為準**。

## 調校與升級

- 子代理一律跟主對話用同一個模型。skill `sdlc-tuning` 調的是 Codex 那邊（`sdlc.config.json` 的 model 是 Codex 的模型名），這一版還調不到 Claude Code 的子代理 —— 他問起就照實說。
- 升級（skill `sdlc-upgrade`）之後，新規則從下一個對話才生效（`/clear` 也可以）。
