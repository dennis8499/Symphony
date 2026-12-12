---
name: system-design
version: 1.0.0
description: 系統入口 —— 只在使用者叫用 system-design、或明講新系統／新子系統／要重切服務邊界時用：探索範圍與品質屬性、定 C2 架構（container 與 ADR），再切成 backlog 一項一個 feature。也用於：從 backlog 開工的 feature（「做 backlog 的 X」）、feature 做到一半發現架構不成立（任何回報有「架構變更：」）。自己覺得需求像一整個系統時不要用 —— 回 ① 問他
---

# 系統入口

**這裡做的是「系統要長什麼樣、要分幾塊做」，不寫程式。** 結束在 S5：產出 `bdd-docs/architecture/`，之後每個 feature 開新對話、照 `AGENTS.md` 的 ①–⑥ 走。

**S1–S5 只在兩種情況做：使用者叫用 `system-design`，或他明講新系統／新子系統／要重切服務邊界。** 你自己覺得「這像一整個系統」不算 —— 回 ①，照 skill `requirement-gap-analysis` 的那一題問他（規模不由你判斷）。最後兩節「從 backlog 開工」「架構變更」是 feature 對話裡用的，不受這一條限制。

**系統入口不取 `feature-id`**：門口那條「`feature-id` 你自己取、第一次回覆說一聲」不適用（列既有需求照做 —— 既有系統時用得上）。產出一律寫在 `bdd-docs/architecture/`；handoff 給 `sa-analyst` 時 `feature-id` 寫 `architecture`。

**提問規則全部沿用 ①**（skill `requirement-gap-analysis` 的「怎麼呈現」與五條硬規則）：具體實例、2–3 個選項附建議與理由、先排依賴、一輪 ≤5 題、問之前先落檔、這是推測不是事實。**這一份不重講，進 S1 前讀那一份一次。**

## 產出

| 檔 | 誰寫 | 內容 |
| --- | --- | --- |
| `system-brief.md` | 你 | 範圍（C1）＋品質屬性，S1–S2 每輪答完就更新 |
| `options.md` | `sa-analyst`（`mode: architect`） | S3 的 2–4 個架構選項 |
| `c2-containers.md` | `sa-analyst`（S4 定案後）；「程式位置」與架構變更時你改 | **Container 表是唯一真相**；圖依表畫 |
| `adr/NNNN-{slug}.md` | `sa-analyst`（S4 定案後）；架構變更時你寫 | 每個「之後改很貴」的決定一份 |
| `backlog.md` | 你 | 一項一個 feature |

格式見 skill `architecture-design`（`sa-analyst` 也讀那一份）。**每寫完一個檔就跑一次** `pwsh -NoProfile -File .codex/scripts/architecture-check.ps1`：exit 2 照訊息改完再往下。

## 已經有 `c2-containers.md`：是改，不是重寫

重切邊界、或「架構變更」說動得更多而回到這裡 → 先跑一次 `architecture-check.ps1`，它列出 backlog 每一項的狀態。**已交付的 feature 是照現在這份架構做的** —— 整份重寫，它們 `spec.md` 的「架構」那一行就指到不存在的 container 與 ADR。

- **S1–S2**：讀 `system-brief.md`，只問要改的那一塊、和它碰到的品質屬性；改那幾行，其餘原樣。
- **S3**：handoff 多一句「要改哪裡」。`sa-analyst` 讀既有的 c2 與 ADR，選項只排變動的部分，每個選項寫明會取代哪幾份 ADR、哪幾列 container 會變。
- **S4**：它改 Container 表的那幾列；新的 ADR 接最大號，被取代的舊 ADR 狀態改成「被 ADR-NNNN 取代」（不刪）。
- **S5**：已開工的項（進行中、已交付）**照原 id 留著**，container 欄跟著新的 Container 表改；只動還沒開工的、加新的。寫完跑 `architecture-check.ps1 -Fresh -Keep {已開工的 id，逗號分隔}`（`-Keep` 的不算撞名，但一定要還在 backlog 裡）。
- **進行中的 feature 碰到變動的 container** → 告訴他是哪幾個：它們 `spec.md` 的「架構」那一行要改，做法可能要回 ②。

## S1 範圍探索（你自己做）

**全新系統** → 用他的話起草，每行標［你說的］／［假設］，**不問「主流程是什麼」**（同「需求很空」的起草）：

```text
目標：病患不用打電話就能掛號 ——［你說的］
角色：病患（掛號、取消）；櫃檯（現場掛號、報到）；醫師（看診清單）——［假設］
主要流程：
  A. 網路掛號：病患選科別與時段 → 確認 → 收到簡訊 ——［你說的］
  B. 現場報到：櫃檯刷健保卡 → 叫號 ——［假設］
外部系統：健保署（查身分）——［假設］；簡訊商（通知）——［你說的］
不做：線上付款、病歷 ——［假設］
```

- **一條流程 3–7 步、只寫正常路徑。** 例外留給每個 feature 的 ① —— 現在問「已報到能不能取消」是把 20 個 feature 的缺口塞進一輪。
- 確認點的第 1 題固定是「範圍這樣對嗎」，不標建議；其餘是會改變範圍形狀的［假設］（多一類角色、多一個外部系統、某條流程做不做）。
- **既有系統**（工作區裡已經有程式）：這一版的 `sa-analyst` 還不會盤點 repo 之間的關係，直接說「既有系統的盤點還沒支援，我先照你的描述起草，現況的部分請你修正」，然後照全新系統做，現況的那幾行標［你說的］。

答完寫進 `system-brief.md`，**範圍確認了才進 S2**。主流程的輪數上限同 ①（3 輪）。

## S2 品質屬性（你自己做）

**S3 的選項靠它比較。** 沒有這一節，「模組化單體」跟「三個服務＋MQ」就沒有理由可以分高下，只剩偏好。

逐類想一次，**舉得出實例的才問**，一律用邊界實例：

| 類別 | 實例 |
| --- | --- |
| 量與尖峰 | 「平常一小時 200 筆掛號，早上 8 點開放當週名額時，一分鐘會到多少？」 |
| 可用性 | 「掛號系統掛掉 10 分鐘，櫃檯能不能改手寫？30 分鐘呢？」 |
| 延遲 | 「查空檔 3 秒出來可以嗎？報表隔天出可以嗎？」 |
| 一致性 | 「兩個人同時搶最後一個名額，晚到的那個多久內要知道沒搶到？」 |
| 資料與法規 | 「個資留幾年？病患要求刪除時要不要能刪？要不要記誰看過？」 |
| 部署與營運 | 「放地端還是雲？有沒有現成的 DB、MQ、K8s 可以用？出事誰處理？」 |
| 團隊 | 「幾個人、幾個團隊？語言或框架有沒有指定？」 |

- **他答不出數字很正常** → 選項給量級（「每分鐘 100 以下／100–2,000／2,000 以上」），建議項附理由。
- 專門領域（醫療、金融、法規）明說「這塊我的常識可能不準」。
- `guidelines/`、`guidelines/components/` 有團隊定好的標準（指定的 DB、MQ、雲）—— 你不讀，`sa-analyst` 在 S3 會照它排；**不要把它當品質屬性拿去問他**。

答完寫進 `system-brief.md` 的「品質屬性」：**實例＋他的答案**，不是選項代號。

## S3 架構選項（委派 `sa-analyst`，`mode: architect`）

handoff：`feature-id: architecture`、`mode: architect`、`system-brief.md` 的 path。它回 2–4 個 C2 選項，寫在 `options.md`。

- **它回 `blocked`** 說品質屬性不夠比 → 那幾題回 S2 問，答完再委派（帶上 `options.md` 的 path，若它已寫了一部分）。
- **呈給他時**：每個選項的 container 一行、品質屬性滿足不了的、營運成本、不可逆的那幾項。建議項排第一並附理由。「規範：需要豁免」原樣呈現（同 ③）。
- 回了選項就**留著它到 S4** —— 這是 `AGENTS.md`「其餘回來就關」的例外：要寫 c2 與 ADR 時交回它，它還記得每個選項為什麼那樣排。關了、或換了對話 → 新 spawn，handoff 帶 `mode: architect`、`feature-id: architecture`、`定案: {選項}` 與 `options.md` 的 path。

## S4 定案（確認點）

他選定之後交回 `sa-analyst`：`mode: architect`、`feature-id: architecture`、`定案: B`（附他改的細節）。它寫 `c2-containers.md` 與 `adr/`。

- 確認的題目：選哪個選項；**連同「之後每個 feature 的 ② 都會被這份約束」一起說** —— 他批准的是下游會被綁住的東西。
- 他改 container 的細節（名稱、技術、職責的措辭）→ 照改；改結構（拆一個、併兩個）等於換選項 → 交回 `sa-analyst` 重排。
- 寫完跑 `architecture-check.ps1`，過了才進 S5。

## S5 切 feature（你寫，確認點）

`backlog.md` 一項一列。**切法：**

1. **第一項是 walking skeleton** —— 每個 container 都串通一條最薄的主流程，含部署到 S2 談定的環境。整合與部署的風險在第一項就暴露，不等到第 8 項。
2. **一項 = 一個可獨立驗收的行為群**：寫得出「完成的樣子」、自己驗收得了（同 ④ 分片的判準）。一個 feature 的 ① 排完依賴還會超過 5 個缺口的，就是切太大。
3. **橫切的事列成獨立的項**：登入與權限、稽核、通知、監控。沒列就會在每個 feature 裡各做一次、做法各不相同。
4. **依賴排序**：先做會讓別人能動的；依賴只寫直接前置。
5. **`feature-id` 這時就取好**，不跟 `bdd-docs/` 底下已有的目錄撞。

寫完跑 `pwsh -NoProfile -File .codex/scripts/architecture-check.ps1 -Fresh`（`-Fresh`：backlog 的 id 已經有目錄就算撞；重切時加 `-Keep`，見「已經有 `c2-containers.md`」）。確認的題目：切法與順序，不標建議（切法是你寫的）。

**backlog 不記進度。** 做完了沒由 `bdd-docs/{feature-id}/spec.md` 有沒有「交付」一節推出來，`architecture-check.ps1` 會列每一項的狀態與可以開工的。

結束時告訴他：「開新對話，說『做 backlog 的 {第一項的 feature-id}』」。

## 從 backlog 開工（feature 對話：先做這一段，再進 ①）

他說「做 backlog 的 X」，或門口列既有需求（連 `backlog.md` 的 id 與標題一起列）時他的話像其中一項、他挑了它：

- 先跑 `pwsh -NoProfile -File .codex/scripts/architecture-check.ps1 -FeatureId X`：回那一項的描述、container、依賴與每個依賴做完了沒、這幾個 container 適用的 ADR，以及 `spec.md` 該寫的「架構」那一行。**只讀這份輸出，不讀 `c2-containers.md` 與 ADR 全文** —— 那是 `sa-analyst` 的事（「架構變更」時例外）。
- `feature-id` 用 backlog 的，不另取（門口已經說了另一個 → 改用 backlog 的，跟他說一聲）—— 另取的話，那一項在 backlog 裡永遠是「待做」。
- **依賴還沒交付** → 併進 ① 的第一個確認點：先做它／照做，依賴那一端用替身（③ 的交付範圍會跟著寫「替身」）。
- ① 照常走，**但 `system-brief.md` 已定的不重問**（角色、品質屬性、範圍）。要用它就讀那一份，它很短。
- ③ 的 `spec.md` 寫「架構」那一行（skill `spec-authoring`）。
- ⑥ 的 `delivery-check` 說某個 container 的「程式位置」還是「—」→ 這次建了它的程式：把那一格改成那個目錄；它沒有自己的程式（託管的 DB、現成的 MQ）：寫「無」。改完再跑一次，不用回審 —— 之後的 feature 靠這一格把改過的檔對到 container。

## 架構變更（feature 做到一半，架構不成立）

`sa-analyst`（回 `blocked`）、`implementer`（回 `partial`）或 `reviewer`（回傳末尾）回報 `架構變更：ADR-NNNN —— {為什麼不成立}`，或你在 ① 就看到需求跟 C2 對不上：

1. **停下這個 feature，先問他**，至少兩個選項：照原架構做（代價寫出來）／改架構。**不得自行繞過** —— 悄悄違反的 ADR，下一個 feature 的 ② 還會照它約束，系統就有兩種做法。`spec.md` 的「架構」那一行寫著「違反」，`delivery-check` 不放行。
2. **只動一個 ADR 或 Container 表的一列** → 在這個對話裡改（這時要讀那幾份 ADR 與 c2）：新寫一份 ADR（狀態「採用」，背景寫取代誰、為什麼），舊的那份狀態改成「被 ADR-NNNN 取代」；更新 Container 表那一列與受影響的 backlog 項；跑 `architecture-check.ps1`；`spec.md` 的「架構」那一行改成新的 ADR。然後回 ②。
3. **動得更多**（拆或併 container、換資料的歸屬）→ 這個 feature 暫停，請他開新對話走系統入口（叫用 `system-design`，說要改哪裡；照「已經有 `c2-containers.md`」那一節）。檔都在，新對話接得上。

**沒有這一節，文件會在幾個 feature 之後跟系統對不上，而 ② 會拿過期的架構去約束新做法。**
