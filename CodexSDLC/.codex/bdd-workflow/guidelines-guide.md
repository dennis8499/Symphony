# guidelines/ 使用說明

本說明屬於工作流，隨 `update` 更新。團隊規範寫於專案根的 `guidelines/`，該目錄屬於專案。

規範不放在 `AGENTS.md`、`.codex/` 或 `.agents/`：這三處於升級時覆蓋，寫入其中的規範會無聲消失。`guidelines/` 不覆蓋，唯未修改過的原廠 `README.md` 會換成新版。

- 首次 `install` 且專案沒有 `guidelines/` 時，放入範例骨架（`api.md`、`sql.md`、`coding.md`、`testing.md`、`frontend.md`、`rules.json`），請改寫為團隊規範。
- 每個專案各有一份；跨 repo 共用時，將 `guidelines/` 掛為 git submodule。

## 兩種規範

| | 條文（`*.md`） | 規則（`rules.json`） |
| --- | --- | --- |
| 內容 | 需判斷者：API 設計、分層 | 可機械判定者：禁用的語法或 API |
| 執行 | agent 讀入後遵守 | `guideline-gate` 於每次寫檔後掃描 |
| 強制力 | 依賴 agent 遵守 | `block` 直接使該次寫檔失敗 |
| 成本 | 每次委派消耗 token | 無 |

可寫成規則者，優先寫成規則。

## 條文：檔名決定什麼時候讀

| 檔 | 讀取者 | 時機 |
| --- | --- | --- |
| `coding.md` | `implementer`、`reviewer`；`sa-analyst` 只讀 `## MUST` | 每次 |
| `testing.md` | `implementer`、`reviewer` | 每次 |
| 其他檔名的頂層 `.md`（團隊自己加的，例：`security.md`） | 同 `coding.md` | 每次 |
| `sql.md` | `sa-analyst`、`implementer`、`reviewer` | 涉及查詢或 schema 時 |
| `api.md` | `sa-analyst`、`implementer`、`reviewer` | 涉及對外 API 時（`sa-analyst` 產生契約時也讀） |
| `frontend.md` | `sa-analyst`、`implementer`、`reviewer` | 涉及前端時（選用：沒有這個檔就照專案慣例） |

- 其他檔名每次都讀（5.3.0 起），所以只放每次都適用的；只在改動碰到某個元件時才該讀的，寫成下一節的元件規範。`orchestrator` 不讀任何規範。
- **agent 不讀的**：`README.md`、子目錄裡的 `.md`（`components/` 以外）、不是 `.md` 的檔（公司規範的 docx／pdf 直接放進來沒有用，要摘成 `.md`）。`agent-lint` 檢查 8（`doctor`、`install` 會跑）會提出。
- `frontend.md` 是選用檔：沒有前端的專案可以刪掉，`doctor` 不會因為缺它而報錯；其餘固定檔名缺了會提醒。
- 每條須列於 `## MUST` 或 `## SHOULD`；未標者視為 SHOULD。違反 MUST 判為必修（`implementer` 無法遵守時回報 `blocked`）；違反 SHOULD 僅為建議，不構成 FAIL，但交付時會列給使用者。公司規範標【強制】的條文要放進 `## MUST` —— 放在別處只會被當成 SHOULD（檢查 8 會提出）。
- 標題含「不管」的那一節（範例檔的「這裡不管的事」）是說明，不是規範，寫在裡面的條目不會被照做（檢查 8 會提出）。新增條文放進 `## MUST` 或 `## SHOULD`。
- 每檔不超過 150 行；冗長的公司標準僅摘錄要守的條文。**連結指向的內容 agent 不會去讀** —— 要守的一定要寫在檔內，連結只給人看。
- 寫「不得如何」，不寫現況。現況由 `sa-analyst` 記錄於 `bdd-docs/project-map.md`；兩者混寫會使不合規的既有寫法成為標準。既有程式碼違反 MUST 時，新寫的照規範，不照旁邊的寫法（`sa-analyst` 會在做法的「規範」那一行先標出來）。
- 範例檔說「格式與命名交給 formatter／linter」，前提是 **build 會跑它**（例：.NET 的 analyzer 加 `TreatWarningsAsErrors`、接在 build／test script 裡的 eslint）—— 工作流本身不跑 linter。build 不跑的，判得出來的寫成 `rules.json`，判不出來的寫成條文。

```markdown
## MUST
- 對外 endpoint 一律 `/api/v{n}/{resource}`，動詞不進 path

## SHOULD
- 列表預設每頁 20 筆
```

## 編號與逐條核對（5.3.0）

規範只在動手前讀一次，寫到後面就被沖淡；事後被問「為什麼沒照這條」，agent 又認得出來 —— 缺的是逐條對照那一步。所以：

- `pwsh -NoProfile -File .codex/scripts/guideline-must.ps1 [-FeatureId {id}]` 列出每一份的條文與編號：`## MUST` 那幾節的頂層條目依序是 `coding.md#M1`、`#M2`…，其餘是 `#S1`、`#S2`…；帶 `-FeatureId` 時加上 `spec.md`「元件規範」那一行列的元件規範（`components/kafka.md#M1`）。編號照位置，不用自己維護；改了規範檔，編號跟著移。
- `implementer` 回報之前（修正輪也一樣）照它逐條對這次的 diff。
- `reviewer` 在 `review.md` 寫「## 規範核對」：每一條 MUST 一行 —— `符合`／`不適用 —— 理由`／`違反 —— 發現 N`；`sql.md`、`api.md`、`frontend.md` 整份跟這次無關可以寫一行 `sql.md：不適用 —— 理由`。違反 SHOULD 的 [建議] 寫出編號。
- ⑥ `delivery-check` 核對每一條 MUST 都有判定，[建議] 引用的 SHOULD 編號都寫進了交付 —— 使用者在交付時就看得到這一版沒照哪幾條，不必等事後問。審核之後改了規範檔、編號移了，它會報缺哪幾條，重審一次就好。

## 元件規範：`components/*.md`

團隊對某個元件定好的標準用法（Kafka、Redis、檔案上傳、排程、對外 HTTP client…），一個元件寫一份，放在 `guidelines/components/`。上面那幾個固定檔名是「每次都讀、或照領域讀」；元件規範**只在改動碰到那個元件時才讀**，所以每份自己在檔頭宣告什麼時候適用：

```markdown
---
applies-when:
  dependencies: [spring-kafka, Confluent.Kafka*, kafkajs]   # 套件名，* 為萬用字元，不分大小寫
  paths: ["**/messaging/**", "**/*Consumer.*"]              # 同 rules.json 的 applies-to
  keywords: [kafka, topic, consumer group, 事件]            # 給 sa-analyst 判斷做法會不會引進它
---
## MUST
- topic 命名 `{domain}.{entity}.{event}.v{n}`
- consumer 必須冪等（以 eventId 去重），重試 3 次後送 `{topic}.dlq`

## SHOULD
- partition key 用聚合根 id
```

- 檔名用小寫英數與連字號（`kafka.md`）；三個 key 至少一個有值，寫在同一行的 `[a, b]`。`## MUST`／`## SHOULD` 的判法、150 行上限、「寫規定不寫現況」同條文。
- 誰判斷適用：
  - **②** `sa-analyst` 跑 `component-match.ps1`，得到專案已經用到哪幾份（依賴、命中的檔）；做法**新引進**的元件由它對照 `keywords` 判斷。每個做法標一行「元件規範：」，違反 MUST 照樣標「需要豁免」。
  - **③** orchestrator 把選定做法的那一行抄進 `spec.md`，**只顯示、不問**；判錯了，使用者看到可以直接說。
  - **④⑤** `implementer` 與 `reviewer` 只讀那一行列的檔（兩邊同一批）。收尾前各跑一次 `component-match.ps1 -Changed -FeatureId {id}`：這次改過的檔命中 `paths`、或 manifest 新增的行提到 `dependencies`，而那一行沒列 → 讀它、照它做，回報「元件規範漏列：」，orchestrator 補進 `spec.md`。
  - **⑥** `delivery-check` 用同一套比對再擋一次（`component-guideline-unlisted`）。
- 只有 `keywords` 的元件規範合法，但 ④⑤⑥ 的機械比對永遠不會命中，只靠 ② 的判斷。
- 能寫成 regex 的禁令（例：`enable.auto.commit=true`、`acks=0`）一樣寫進 `rules.json`，`applies-to` 限定設定檔即可。
- 修改後驗證：`pwsh -NoProfile -File .codex/scripts/component-match.ps1 -Validate`（`agent-lint` 檢查 8 與 `doctor` 也會報檔頭有誤的那份）。看這個專案用到哪幾份：不帶參數跑同一支。

## 規則：`rules.json`

```jsonc
{ "rules": [
  { "id": "sql-no-nolock",
    "applies-to": ["**/*.sql", "**/*.cs"],   // 省略 = 所有檔
    "pattern": "(?i)\\bWITH\\s*\\(\\s*NOLOCK\\s*\\)",
    "severity": "block",                      // 省略 = warn
    "message": "禁止 NOLOCK —— 會讀到未提交的資料",
    "fix": "改用 READ COMMITTED SNAPSHOT，或明確接受髒讀並寫進 spec.md" }
]}
```

- 預設 `warn`；`block` 須明確指定。**`warn` 只提醒、擋不住** —— 公司明定一定要守、又判得出來的禁令直接給 `block`（先 `-Validate`，再拿它掃一次既有程式碼看有沒有誤判）。
- hooks 沒有被信任（Codex）、或公司只允許管理員部署的 hooks 時，寫檔當下不會掃；`doctor` 會顯示 hooks 的狀態，⑥ `delivery-check` 會對改過的檔再跑一次 `block` 規則。
- 不掃描 `bdd-docs/`、`guidelines/`、`.codex/`、`.agents/` 與建置產物。
- 結果僅含 rule id、檔:行、message、fix，不輸出命中的原始內容。
- 規則檔有誤時不阻擋，但每次寫檔均提出警告。
- 修改後驗證：`pwsh -NoProfile -File .codex/scripts/guideline-gate.ps1 -Validate`。
- 暫停全部規則：建立空檔 `guidelines/.gate-disabled`。

## 由審核歸納規範

同一類問題於**兩個以上需求**的審核（⑤）中被提出時，宜改寫為規範；僅於單一需求中反覆出現者不在此列。

於 Codex 中要求「把審核一再抓到的問題整理成規範」，skill `review-learning` 將：

1. 讀取 `sdlc.ps1 learn -Json`，依問題性質歸類，保留兩個以上需求共有的類別；已有規範涵蓋者，改為提議修改該條。
2. 起草：可由 regex 判定者寫成 `rules.json` 規則（`warn`），其餘寫成對應 `.md` 的條文（`## SHOULD`）。
3. 驗證：以暫存規則檔執行 `-Validate`，並掃描現有程式碼確認無誤判；既有違規僅列出，不修改。
4. 逐類詢問，經同意者方寫入。

- 僅檢視清單：`pwsh .codex/scripts/sdlc.ps1 learn`（唯讀）。
- 清單取自 `bdd-docs/{feature-id}/reviews/` 的各輪快照（4.19.0 起由 `dlp-gate` 留存）；hooks 未信任或 `bdd-docs/.dlp-disabled` 存在時不留存。
- 規範僅對之後的寫檔與委派生效。
- **交付之後才發現某條規範沒被照做**：跟 Codex 說「為什麼沒照 {那一條}」，skill `review-learning` 先查那條為什麼沒生效（不在清單上、寫錯了地方、是 SHOULD、還是審核判錯），再提議怎麼補（搬位置、升成 MUST、改寫成 `block` 規則）。

## 規範對做法的影響

`sa-analyst` 提出做法前會讀取 `api.md`、`sql.md`（涉及前端加 `frontend.md`），以及 `coding.md` 與其他檔名的 `## MUST`，並於每個做法標示「規範：符合／違反 X，需要豁免」。違規的做法僅標示、不刪除，由使用者於 ③ 決定是否豁免。做法要碰的既有程式碼本身違反 MUST 時，標成「符合（既有 {path:line} 違反 X，新程式碼照規範）」—— ④ 照規範寫會跟周圍不一致，③ 先讓使用者看到；要的是一致，就得要一次豁免。照 MUST 才做得出來的改動，算進做法的改動範圍。
