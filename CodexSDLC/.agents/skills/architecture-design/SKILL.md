---
name: architecture-design
version: 1.0.0
description: bdd-docs/architecture/ 底下五個檔的格式（system-brief、options、c2-containers、adr、backlog）與 spec.md 的「架構」那一行。用於：sa-analyst 的 mode: architect 排 C2 選項、定案後寫 c2 與 ADR；orchestrator 寫 system-brief 與 backlog、⑥ 補「程式位置」、架構變更時改 ADR 與 c2
---

# 架構檔的格式

**格式不是品味問題：`architecture-check.ps1` 靠它解析，`sa-analyst` 在每個 feature 的 ② 靠它找約束。** 標題、表頭、`- 狀態：` 這幾樣寫錯，檢查會紅；檢查沒涵蓋的地方寫錯，下游會讀不到。

**C2 是止點。** 不畫 container 內部的元件（C3）—— 那是每個 feature 的 ② 與 `project-map.md` 的事，畫了就是第二份跟程式碼一起走鐘的文件。

## `system-brief.md`（orchestrator）

```text
# {系統名} —— 系統範圍
## 目標
## 角色
{角色 —— 要完成什麼，一行一個}
## 主要流程
{A. 流程名：步驟 → 步驟 → …，一條 3–7 步，只寫正常路徑}
## 外部系統
{名稱 —— 拿什麼／通知什麼 —— 誰負責}
## 不做
## 品質屬性
- {實例} —— {他的答案}
## 限制
{團隊、指定的技術、既有設施；沒有寫「無」}
```

上限約 80 行。還標［假設］的行照留 —— `sa-analyst` 排選項時會把依賴假設的地方寫進風險。

## `options.md`（`sa-analyst`，`mode: architect`）

```text
# 架構選項
依據：system-brief.md（品質屬性 {N} 條）

## A) {一句話：例如「模組化單體＋一個 PostgreSQL」}
### Container
| id | 名稱 | 職責 | 技術 | 擁有的資料 |
|---|---|---|---|---|
### 關係
| 從 | 到 | 方式 | 用途 |
|---|---|---|---|
### 品質屬性
- {system-brief 的那一條}：{怎麼滿足 | 滿足不了：為什麼}
### 成本
- 營運：{要顧幾個部署單位、要什麼設施}
- 團隊：{要會什麼}
- 第一個 feature：{walking skeleton 要建多少東西}
### 不可逆
- {之後改很貴的：資料怎麼切、事件契約、對外 API}
### ADR
- {這個選項定案時要記成 ADR 的決定，一行一個}
- 規範：符合 | 違反 {哪一條}，需要豁免 | 無
- 元件規範：{適用的 guidelines/components/ 檔，各附一句為什麼} | 無

## B) …

## 我建議
{哪一個、為什麼。建議取滿足品質屬性的最簡單選項：沒有一條品質屬性逼你拆，就不拆。}
```

- **2–4 個，要真的不同**：判準是「container 的切法或資料的歸屬不一樣」。同樣的切法換一個框架不算另一個選項。
- **每一條品質屬性都要對到**，滿足不了就照寫 —— 那正是使用者選的依據。
- 上限約 150 行。超過 → 建議項寫全，其餘只寫 Container 表與「品質屬性」，「沒做完」寫明。
- **已經有 c2（改架構）**：標題下多一行 `要改：{handoff 說的那一塊}`；每個選項的 Container 表只列會變的那幾列（新增、改、拿掉的標出來），「ADR」那一節寫明取代哪幾份（`- 取代 ADR-0002：{為什麼}`）。沒變的不重抄。

## `c2-containers.md`（`sa-analyst`，S4 定案後；「程式位置」與架構變更時 orchestrator 改）

```text
# {系統名} —— C2
定案：options.md 的「B)」（{日期}）

## Container
| id | 名稱 | 職責 | 技術 | 擁有的資料 | 程式位置 |
|---|---|---|---|---|---|
| web | 掛號網站 | 病患與櫃檯的畫面 | React | 無 | — |
| api | 掛號 API | 掛號、名額、報到 | ASP.NET Core | 無 | — |
| db | 掛號資料庫 | 儲存 | PostgreSQL | 掛號、名額、病患 | — |

## 外部系統
| id | 名稱 | 誰負責 | 介面 |
|---|---|---|---|
| sms | 簡訊商 | 廠商 | HTTPS |

## 關係
| 從 | 到 | 方式 | 用途 |
|---|---|---|---|
| web | api | HTTPS/JSON，同步 | 所有操作 |
| api | db | SQL | 讀寫 |
| api | sms | HTTPS，非同步重試 | 掛號通知 |

## 圖
（mermaid flowchart，依上面三張表畫）
```

- **`id` 是小寫 kebab-case**，全檔唯一（Container 與外部系統共用一個命名空間）。backlog、ADR、`spec.md` 都用 id 引用。
- **「擁有的資料」是邊界**：一份資料只歸一個 container。別的 container 要用 → 透過關係表裡的介面拿，不直接讀它的表。`reviewer` 照這一欄查越界。
- **「程式位置」**：這個 container 的程式在工作區的哪個目錄（相對根目錄；好幾個就「、」分隔）。三種值：目錄（例 `frontend/`、`backend/src/Api/`）；`—` = 還沒建；`無` = 沒有自己的程式（託管的 DB、現成的 MQ）。**定案時不猜**：還沒建的一律寫 `—`，不要先寫打算放的目錄 —— 實際建在別處時那一格就錯了，而 `—` 會被補對（`architecture-check` 也擋指到不存在的目錄）。已經有程式的照填。**第一個建它的 feature 在 ⑥ 由 orchestrator 補上** —— `delivery-check` 看到「架構」那一行列了還是 `—` 的 container 就不放行。`architecture-check -Files` 靠這一欄把改過的檔對到 container（最長的前綴勝）。
- **圖用 Mermaid `flowchart`**（不用 `C4Container`，那是實驗功能，各平台顯示不一致）。外框用 `subgraph` 表示系統邊界，外部系統畫在框外。**表跟圖對不上時以表為準**，改表時圖一起改。

## `adr/NNNN-{slug}.md`（`sa-analyst` 定案時；架構變更時 orchestrator）

```text
# ADR-0001：{決定，一句話}
- 狀態：採用
- 日期：{日期}
- container：api、db
## 背景
{為什麼要決定；對應 system-brief 的哪幾條品質屬性}
## 決定
## 考慮過的選項
{其餘選項，各一行為什麼沒選}
## 後果
{變容易的、變難的、之後要守的規矩}
```

- 檔名 `NNNN-{slug}.md`，四位數，跟標題的編號相同；編號不重複，新的接在最大號後面。
- **`- 狀態：`** 只有兩種：`採用`、`被 ADR-NNNN 取代`。**不刪舊的 ADR** —— 被取代的照留，新的那份「背景」寫它取代誰、為什麼。
- **`- container：`** 寫這個決定約束哪幾個 container 的 id（「、」分隔），約束整個系統寫 `全部`。`architecture-check` 靠它算出每個 feature 適用哪幾份。
- 一份一個決定。一個選項定案通常產生 3–6 份：container 的切法、各自的技術、資料歸屬、同步或非同步、部署方式。

## `backlog.md`（orchestrator，S5）

```text
# Backlog
| feature-id | 標題 | 完成的樣子 | container | 依賴 | 規模 |
|---|---|---|---|---|---|
| walking-skeleton | 最薄的一條掛號 | 病患在網站送出一筆掛號，api 寫進 db，部署到測試環境 | web、api、db | — | 中 |
| auth | 登入與角色 | 病患、櫃檯、醫師各自登入後只看到自己的功能 | web、api | walking-skeleton | 中 |
```

- `feature-id`：小寫 kebab-case，不能是 `architecture`。
- `container`：c2 的 id，「、」分隔。
- `依賴`：直接前置的 `feature-id`，「、」分隔；沒有寫 `—`。
- `規模`：`小`／`中`／`大`。**`大` 代表還要再切**，`architecture-check` 會提醒。
- **不加狀態欄** —— 做完了沒由 `bdd-docs/{feature-id}/spec.md` 推出來。

## `spec.md` 的「架構」那一行

有 `c2-containers.md` 的專案，每個 feature 的做法底下都要有：

```text
- 架構：api、db；ADR-0001、ADR-0003
```

- 分號前是這次動到的 container id，分號後是**適用的 ADR 全部列出**（`- container：` 含這幾個 id 之一、或寫 `全部`、而且狀態是採用的）。一份都不適用寫 `ADR 無`；一個 container 都沒動到寫 `- 架構：無；ADR 無`。
- **不用自己算**：backlog 的項 → `architecture-check.ps1 -FeatureId X` 印出來；其餘 → `-Files {要改的檔，逗號分隔}`（程式位置還是 `—` 就用 `-Containers {id}`）。
- `implementer`、`reviewer` 讀的就是這一行列的 ADR。`delivery-check` 會核對：container 存在、ADR 存在且沒被取代、適用的都列了、沒寫著「違反」、每次迭代都有自己的一行，而且**這次改過的檔落到的 container 都列了**（照「程式位置」對；改的檔是前一個還沒 commit 的 feature 留下的，也會算進來）。
