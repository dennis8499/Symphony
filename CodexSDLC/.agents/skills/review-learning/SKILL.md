---
name: review-learning
version: 1.2.0
description: "Use when: 使用者要把審核（⑤）一再抓到的問題變成團隊規範（「把審核常抓到的問題整理成規範」「reviewer 一直抓同一種錯」「從 review 學規則」）；或交付之後才發現某條規範沒被照做（「為什麼沒照規範」「guidelines 寫了卻沒執行」）。讀 sdlc.ps1 learn／guideline-must.ps1 → 歸類或找出沒生效的原因 → 起草 rules.json／guidelines/*.md → 使用者確認 → 才寫。"
---

# 把一再被抓的錯，往前移成規範

⑤ 抓到一個錯，只讓**這個**需求多跑一輪修正；下一個需求還是可能犯同一個。同一類錯在**不同需求**裡被抓第二次，就往前移：

- **判得出對錯的**（不准出現的語法、API、寫法）→ `guidelines/rules.json`。寫檔當下 `guideline-gate` 就擋，不必等到 ⑤，也不用付 token。
- **要判斷的**（設計、分層、測試怎麼寫才算有測到）→ `guidelines/*.md` 的 `## MUST` 或 `## SHOULD`。`implementer` 動手前讀到，`reviewer` 拿同一批審。

這不是 ①～⑥ 流程的一部分，是使用者叫你做才做。**規範是團隊的：起草可以，寫進去要他點頭。**

## 1. 拿清單

```
pwsh .codex/scripts/sdlc.ps1 learn -Json
```

讀 `data.learn`：

- `findings[]`：`feature`、`severity`（必修｜建議）、`location`、`file`、`problem`、`failure`（會怎麼壞）、`rounds`（同一需求裡出現在幾輪）。同一需求內已去重。
- `features[]`：`snapshots` 是 0 的需求只剩最後一輪 —— 已經修掉的 [必修] 看不到，那幾個需求的「沒出現」不代表沒犯過。
- `guidelines.files`、`guidelines.ruleIds`：已經有的規範檔與規則 id。

`counts.features` 小於 2 → 跟使用者說「需求還太少，看不出哪些是一再出現的」，列出現有的 [必修] 就停。

## 2. 歸類

把 `findings` 依**問題的本質**分組，不是依措辭或檔名：「斷言只檢查不丟例外」與「測試沒有 assert」是同一類；「同一個檔被抓兩次」不一定是同一類。

只留**出現在 2 個以上需求**的類別。只在一個需求裡、多輪都被抓的，是那次實作的問題，不是規範缺了 —— 不提。

每一類先查兩件事，有一件成立就**不提新規範**，改成跟使用者說明：

- **已經有規範了**（`guidelines/*.md` 裡寫了、或 `ruleIds` 有一條在管）→ 規範在，但沒擋住。是規則的 pattern 漏了寫法，還是那條是 SHOULD 該升成 MUST？提的是**修改那一條**。
- **是這套工作流本身的檢查**（step 措辭被改、`.feature` 沒逐字照抄、`spec.md` 範圍外的改動）→ 那些已經有 `gherkin-check`、`handoff-lint` 與 reviewer 的固定檢查在管，不是團隊規範的事。

## 3. 起草

**能寫成 `rules.json` 就寫成 `rules.json`** —— 判準：一個 regex 判得出「出現就一定錯」。判不出來（要看上下文、要讀懂語意）就寫成 `.md` 的一條。

`rules.json` 的一條（欄位見 `.codex/bdd-workflow/rules.schema.json`）：

- `id`：kebab-case，不跟 `ruleIds` 撞名。
- `applies-to`：只列這類錯會出現的副檔名。
- `severity`：先給 `warn`。`block` 會讓那次寫檔直接失敗 —— 只有使用者明講要擋才用。**是公司明定一定要守的，提議 `block`**：`warn` 只提醒，擋不住。
- `message` 寫「為什麼錯」，`fix` 寫「改成什麼」。

**驗兩次，都要做：**

1. 規則檔本身：把草稿寫進一個暫存檔（不是 `guidelines/rules.json`），跑
   `pwsh -NoProfile -File .codex/scripts/guideline-gate.ps1 -Validate -RulesFile <暫存檔>`，要 exit 0。
2. 誤判：拿暫存檔掃一次這類錯會出現的現有程式碼，
   `pwsh -NoProfile -File .codex/scripts/guideline-gate.ps1 -RulesFile <暫存檔> -Path <檔...> -Json`。
   當初被抓的那幾處多半已經修掉，所以**命中的每一處不是既有的違規就是誤判** —— 逐一看，誤判就改 pattern 重驗。既有的違規照實列給使用者，不要順手改。

驗完刪掉暫存檔。

`.md` 的一條：

- 放進讀者對得上的檔 —— `coding.md`（實作）、`testing.md`（測試）、`sql.md`（查詢或 schema）、`api.md`（對外 API）。**盡量不要新開檔名**：其他檔名的頂層 `.md` 每次委派都讀，多一份就每次多付一份 token。檔不存在就提議建那個檔名。只跟某個元件（Kafka、Redis…）有關的例外：寫進 `guidelines/components/` 那一份；還沒有就提議建一份，附檔頭的 `applies-when`（格式見 `.codex/bdd-workflow/guidelines-guide.md`），改完跑 `component-match.ps1 -Validate`。
- 一行，祈使句，寫得出「違反了會怎麼壞」。預設放 `## SHOULD`；放 `## MUST` 等於讓 reviewer 把它判成必修、佔掉修正輪，要使用者選。
- 每份 `.md` 有 150 行上限（檔頭寫的），加之前先數。

## 4. 問使用者

一類一題（格式照你那個工具的「問使用者」）。題目寫清楚：

- 這一類是什麼、在哪幾個需求出現過（`feature` ＋ `location`，各一行，最多 3 個例子）、`failure` 那一句
- 你的草稿（`rules.json` 的那一條，或 `.md` 的那一行與要放的檔、MUST 或 SHOULD）
- 誤判掃描的結果（命中幾處、是什麼）

選項：

1. 照草稿寫進去
2. 寫進去，但改成 {另一個 severity，或 MUST↔SHOULD}
3. 不要，這不是規範的事

一輪最多 5 題，超過的先列標題，問他要不要下一輪。

## 5. 寫

只寫他選了第 1 或第 2 項的。寫進 `guidelines/rules.json`（沒有就新建，帶 `"$schema": "../.codex/bdd-workflow/rules.schema.json"`）或那份 `.md`。寫完：

```
pwsh -NoProfile -File .codex/scripts/guideline-gate.ps1 -Validate
pwsh -NoProfile -File .codex/scripts/agent-lint.ps1
```

都要 exit 0。最後跟他說哪幾條進了哪個檔，以及：規範只對**之後**的寫檔與委派生效；`guidelines/` 升級時不會被覆蓋，用 submodule 共用的話要另外 commit 到那個 repo。

## 交付之後才發現沒照規範

使用者問「為什麼沒照 {某條規範}」—— 規範寫了卻沒生效，**先找出卡在哪一層，再提議補哪裡**（不用等兩個需求：這一條已經是團隊明定的）。跑：

```
pwsh -NoProfile -File .codex/scripts/guideline-must.ps1 -FeatureId {那個需求}
```

照順序對，第一個成立的就是原因：

1. **那條不在清單上** → 沒有人讀到它。看它在哪：不是 `.md`、在子目錄、只在連結指向的文件裡 → 摘成頂層 `.md` 的一條；寫在「這裡不管的事」底下（清單會標 `!`）→ 搬到 `## MUST` 或 `## SHOULD`。
2. **在清單上，但是 `#S`** → 它是 SHOULD：照做是「盡量」，審核只給 [建議]。團隊要的是一定要守 → 提議搬進 `## MUST`；標了【強制】卻不在 MUST 底下的，清單也會標 `!`。
3. **是 `#M`** → 看那個需求的 `bdd-docs/{id}/review.md`「## 規範核對」那一條怎麼判：
   - 判「符合」或「不適用」→ 審核判錯。判得出來的（一個 regex 就知道錯）提議寫成 `rules.json` 的 `block`；判不出來的，條文改寫得更具體（寫出違反了會怎麼壞、舉一個反例）。
   - 根本沒有那一行 → 那個需求是 5.3.0 以前審的，或審核之後規範檔改過、編號移了。
4. **規則在 `rules.json` 卻沒擋下** → `severity` 是 `warn`（只提醒），或 hooks 沒有被信任（`sdlc.ps1 doctor` 看得到）。

已經交付的那一處，照一般的需求或 bug 流程修；這裡只處理「下一次別再漏」。提議照上面「4. 問使用者」的格式問，同意了才寫。

## 不要

- **不要寫進 `.codex/`、`.agents/` 或 `AGENTS.md`** —— 那三處升級時被覆蓋，規範會靜默消失。
- 不要沒經他確認就寫，也不要把「既有的違規」順手修掉。
- 不要從單一需求、單一發現推出規範。
- 不要編例子：題目裡的每個例子都要是 `findings` 裡真的有的那一項。
