# test-architecture-check.ps1
# 架構檔的讀者全是冷啟動的 agent，它們只認 id：backlog 指到不存在的 container、ADR 的狀態寫錯、spec.md 漏列一份適用的 ADR，
# 都不會讓任何測試變紅，只會讓 ② 拿錯的約束排做法、⑤ 照少一份的規矩審。所以每一條檢查都要有一條必紅的案例；
# 反過來，格式照 skill 寫的那一份不能紅（每次都紅的檢查，很快就沒人看）。

$AcScript = (Resolve-Path '.codex/scripts/architecture-check.ps1').Path
$AcRoot   = Join-Path ([IO.Path]::GetTempPath()) 'codex-architecture-check-tests'
$AcUtf8   = [Text.UTF8Encoding]::new($false)

$AcC2 = @'
# 掛號 —— C2
定案：options.md 的「A)」（2026-11-22）

## Container
| id | 名稱 | 職責 | 技術 | 擁有的資料 | 程式位置 |
|---|---|---|---|---|---|
| web | 掛號網站 | 病患與櫃檯的畫面 | React | 無 | frontend/ |
| api | 掛號 API | 掛號、名額 | ASP.NET Core | 無 | backend/ |
| db | 掛號資料庫 | 儲存 | PostgreSQL | 掛號、名額 | — |

## 外部系統
| id | 名稱 | 誰負責 | 介面 |
|---|---|---|---|
| sms | 簡訊商 | 廠商 | HTTPS |

## 關係
| 從 | 到 | 方式 | 用途 |
|---|---|---|---|
| web | api | HTTPS/JSON | 所有操作 |
| api | db | SQL | 讀寫 |
| api | sms | HTTPS | 通知 |
'@

$AcBacklog = @'
# Backlog
| feature-id | 標題 | 完成的樣子 | container | 依賴 | 規模 |
|---|---|---|---|---|---|
| walking-skeleton | 最薄的一條掛號 | 病患送出一筆掛號，部署到測試環境 | web、api、db | — | 中 |
| auth | 登入與角色 | 三種角色各自登入 | web、api | walking-skeleton | 中 |
| sms-notify | 掛號簡訊 | 掛號成功收到簡訊 | api | walking-skeleton | 小 |
'@

function New-AcAdr([string]$num, [string]$title, [string]$status = '採用', [string]$containers = 'api') {
    return "# ADR-${num}：$title`n- 狀態：$status`n- 日期：2026-11-22`n- container：$containers`n## 背景`nx`n## 決定`nx`n"
}

function Write-AcFile([string]$rel, [string]$text) {
    $p = Join-Path $AcRoot $rel
    New-Item -ItemType Directory -Path (Split-Path $p -Parent) -Force | Out-Null
    [IO.File]::WriteAllText($p, $text, $AcUtf8)
}

# 一份過得了的架構：brief、c2、三份 ADR（一份被取代）、backlog 三項；「程式位置」指到的目錄都在（db 還沒建）。
function New-AcProject([string]$c2 = $AcC2, [string]$backlog = $AcBacklog, [switch]$NoAdr) {
    Remove-Item $AcRoot -Recurse -Force -ErrorAction SilentlyContinue
    foreach ($d in 'frontend', 'backend/worker') { New-Item -ItemType Directory -Path (Join-Path $AcRoot $d) -Force | Out-Null }
    Write-AcFile 'bdd-docs/architecture/system-brief.md' "# 掛號 —— 系統範圍`n## 品質屬性`n- 早上 8 點開放 —— 每分鐘 2,000`n"
    if ($c2) { Write-AcFile 'bdd-docs/architecture/c2-containers.md' $c2 }
    if (-not $NoAdr) {
        Write-AcFile 'bdd-docs/architecture/adr/0001-modular-monolith.md' (New-AcAdr '0001' '模組化單體' '採用' '全部')
        Write-AcFile 'bdd-docs/architecture/adr/0002-sync-sms.md' (New-AcAdr '0002' '簡訊同步送' '被 ADR-0003 取代')
        Write-AcFile 'bdd-docs/architecture/adr/0003-async-sms.md' (New-AcAdr '0003' '簡訊非同步重試')
    }
    if ($backlog) { Write-AcFile 'bdd-docs/architecture/backlog.md' $backlog }
}

function Invoke-Ac([hashtable]$p = @{}) {
    Push-Location $AcRoot
    try {
        $p['Json'] = $true
        $r = Invoke-Script $AcScript -Params $p
        $r | Add-Member -NotePropertyName json -NotePropertyValue $(try { $r.stdout | ConvertFrom-Json } catch { $null })
        $r | Add-Member -NotePropertyName codes -NotePropertyValue @($r.json.problems | ForEach-Object { $_.code })
        return $r
    } finally { Pop-Location }
}

function Assert-AcRed($r, [string]$code, [string]$why) {
    Assert-Equal 2 $r.exit "$why —— stdout: $($r.stdout)"
    Assert-True ($code -in $r.codes) "$why：沒報 $code（報了 $($r.codes -join ',')）"
}

Describe-Suite 'architecture-check / 照 skill 格式寫的那一份要綠' {

    It-Should '完整的一份 → exit 0，數得出 container、ADR、backlog 與每項的狀態' {
        New-AcProject
        Write-AcFile 'bdd-docs/walking-skeleton/spec.md' "# walking-skeleton —— x`n## 交付 —— 2026-11-22`n- 殘留風險：無`n"
        Write-AcFile 'bdd-docs/auth/spec.md' "# auth —— x`n"
        try {
            $r = Invoke-Ac
            Assert-Equal 0 $r.exit "stdout: $($r.stdout) stderr: $($r.stderr)"
            Assert-Equal 3 $r.json.summary.containers
            Assert-Equal 1 $r.json.summary.externals
            Assert-Equal 2 $r.json.summary.adopted
            $st = @{}; $rd = @{}; foreach ($i in $r.json.items) { $st[$i.id] = $i.status; $rd[$i.id] = $i.ready }
            Assert-Equal '已交付' $st['walking-skeleton']
            Assert-Equal '進行中' $st['auth']
            Assert-Equal '待做' $st['sms-notify']
            Assert-True $rd['sms-notify'] '依賴都交付了、自己還沒開工 → 可以開工'
            Assert-True (-not $rd['auth']) '進行中的不算「可以開工」'
        } finally { Remove-Item $AcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '不帶 -Json（看進度）：每一項的狀態、可以開工的都印出來' {
        # README 叫使用者用它看進度；只印數量的話，看不出是哪幾項做完了。
        New-AcProject
        Write-AcFile 'bdd-docs/walking-skeleton/spec.md' "# walking-skeleton —— x`n## 交付 —— 2026-11-22`n- 殘留風險：無`n"
        Push-Location $AcRoot
        try {
            $r = Invoke-Script $AcScript
            Assert-Equal 0 $r.exit "stderr: $($r.stderr)"
            Assert-Match 'walking-skeleton（已交付）' $r.stdout
            Assert-Match 'auth（待做）登入與角色；依賴 walking-skeleton' $r.stdout
            Assert-Match '可以開工（依賴都交付了）：auth、sms-notify' $r.stdout
        } finally { Pop-Location; Remove-Item $AcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '迭代：最後一節「交付」之後又開了「## 迭代 N」→ 進行中；那一次也交付了 → 已交付' {
        New-AcProject
        Write-AcFile 'bdd-docs/walking-skeleton/spec.md' "# walking-skeleton —— x`n## 交付 —— 2026-11-22`n- 殘留風險：無`n## 迭代 2 —— 加上取消`n"
        try {
            $r = Invoke-Ac
            Assert-Equal '進行中' @($r.json.items | Where-Object id -eq 'walking-skeleton')[0].status '第二次迭代還在做，卻算成已交付'
            Assert-True (-not @($r.json.items | Where-Object id -eq 'auth')[0].ready) '依賴還在迭代，卻說可以開工'
            Write-AcFile 'bdd-docs/walking-skeleton/spec.md' "# walking-skeleton —— x`n## 交付 —— 2026-11-22`n## 迭代 2 —— 加上取消`n## 交付 —— 2026-11-30`n"
            Assert-Equal '已交付' @((Invoke-Ac).json.items | Where-Object id -eq 'walking-skeleton')[0].status
        } finally { Remove-Item $AcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '沒有 system-brief.md → 提醒、不擋' {
        New-AcProject
        Remove-Item (Join-Path $AcRoot 'bdd-docs/architecture/system-brief.md')
        try {
            $r = Invoke-Ac
            Assert-Equal 0 $r.exit
            Assert-Match 'system-brief\.md' (@($r.json.warnings) -join ' ')
        } finally { Remove-Item $AcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should 'S1–S2 只有 system-brief → 綠（還沒到要檢查的檔）；連目錄都沒有 → exit 1' {
        New-AcProject -c2 '' -backlog '' -NoAdr
        try {
            $r = Invoke-Ac
            Assert-Equal 0 $r.exit "stdout: $($r.stdout)"
            Remove-Item (Join-Path $AcRoot 'bdd-docs/architecture') -Recurse -Force
            $r = Invoke-Ac
            Assert-Equal 1 $r.exit '沒有 architecture/ 卻當成通過'
        } finally { Remove-Item $AcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '規模「大」→ 只提醒、不擋' {
        New-AcProject -backlog ($AcBacklog -replace '\| api \| walking-skeleton \| 小 \|', '| api | walking-skeleton | 大 |')
        try {
            $r = Invoke-Ac
            Assert-Equal 0 $r.exit
            Assert-Match 'sms-notify' (@($r.json.warnings) -join ' ')
        } finally { Remove-Item $AcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

Describe-Suite 'architecture-check / c2 與 ADR：寫錯的每一種都要紅' {

    It-Should '沒有 Container 表 → c2-no-container-table' {
        New-AcProject -c2 "# 掛號 —— C2`n## 圖`nx`n" -backlog ''
        try { Assert-AcRed (Invoke-Ac) 'c2-no-container-table' 'Container 表不見了' } finally { Remove-Item $AcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should 'id 大寫、重複、關係指到不存在的 id → 各自報' {
        $c2 = $AcC2 -replace '\| web \| 掛號網站', '| Web | 掛號網站' -replace '\| sms \| 簡訊商', '| db | 簡訊商' -replace '\| api \| sms \| HTTPS', '| api | mailer | HTTPS'
        New-AcProject -c2 $c2 -backlog ''
        try {
            $r = Invoke-Ac
            Assert-AcRed $r 'c2-bad-id' 'Web 是大寫'
            Assert-AcRed $r 'c2-duplicate-id' 'db 出現兩次（外部系統與 container 共用命名空間）'
            Assert-AcRed $r 'c2-unknown-relation' 'mailer 不存在'
        } finally { Remove-Item $AcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should 'ADR 檔名、標題編號、狀態、取代對象、container 寫錯 → 各自報' {
        New-AcProject -backlog ''
        Write-AcFile 'bdd-docs/architecture/adr/4-bad.md' (New-AcAdr '0004' 'x')
        Write-AcFile 'bdd-docs/architecture/adr/0005-title.md' (New-AcAdr '0006' 'x')
        Write-AcFile 'bdd-docs/architecture/adr/0007-status.md' (New-AcAdr '0007' 'x' '已廢止')
        Write-AcFile 'bdd-docs/architecture/adr/0008-dangling.md' (New-AcAdr '0008' 'x' '被 ADR-0099 取代')
        Write-AcFile 'bdd-docs/architecture/adr/0009-container.md' (New-AcAdr '0009' 'x' '採用' 'billing')
        Write-AcFile 'bdd-docs/architecture/adr/0010-nocontainer.md' "# ADR-0010：x`n- 狀態：採用`n"
        Write-AcFile 'bdd-docs/architecture/adr/0003-dup.md' (New-AcAdr '0003' 'dup')
        try {
            $r = Invoke-Ac
            foreach ($c in 'adr-bad-filename', 'adr-title-mismatch', 'adr-bad-status', 'adr-superseded-by-unknown', 'adr-unknown-container', 'adr-no-container', 'adr-duplicate-number') {
                Assert-AcRed $r $c "ADR 寫錯的那一種沒被抓到"
            }
        } finally { Remove-Item $AcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '「程式位置」指到不存在的目錄 → c2-location-not-found；建了就綠' {
        # 定案時先寫了「打算放的目錄」、實際建在別處：那一格不是「—」，⑥ 不會要人補，改過的檔就默默對不到它。
        New-AcProject -c2 ($AcC2 -replace '\| 無 \| backend/ \|', '| 無 | server/ |') -backlog ''
        try {
            $r = Invoke-Ac
            Assert-AcRed $r 'c2-location-not-found' '指到不存在的 server/ 卻過了'
            Assert-Equal 'api → server/' (@(@($r.json.problems | Where-Object code -eq 'c2-location-not-found')[0].items) -join ',')
            New-Item -ItemType Directory -Path (Join-Path $AcRoot 'server') -Force | Out-Null
            Assert-Equal 0 (Invoke-Ac).exit '目錄建了還是紅'
        } finally { Remove-Item $AcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '「- 狀態：」留空 → 報「狀態是空的」，不是把下一行當成狀態；「Container：」大寫照認' {
        New-AcProject -backlog ''
        Write-AcFile 'bdd-docs/architecture/adr/0004-empty.md' "# ADR-0004：x`n- 狀態：`n- 日期：2026-11-22`n- container：api`n"
        Write-AcFile 'bdd-docs/architecture/adr/0005-upper.md' "# ADR-0005：x`n- 狀態：採用`n- Container：api`n"
        try {
            $r = Invoke-Ac
            Assert-AcRed $r 'adr-bad-status' '狀態留空卻過了'
            $txt = @(@($r.json.problems | Where-Object code -eq 'adr-bad-status')[0].items) -join ' '
            Assert-Match '狀態是空的' $txt
            Assert-True ($txt -notmatch '日期') "把下一行當成狀態了：$txt"
            Assert-True ('adr-no-container' -notin $r.codes) '「Container：」大寫沒認出來'
        } finally { Remove-Item $AcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

Describe-Suite 'architecture-check / backlog：指不到、有環、撞名都要紅' {

    It-Should '有 backlog 卻沒有 c2 → backlog-without-c2' {
        New-AcProject -c2 '' -NoAdr
        try { Assert-AcRed (Invoke-Ac) 'backlog-without-c2' 'S4 還沒定案就切 feature' } finally { Remove-Item $AcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should 'backlog.md 沒有表頭含 feature-id 的表 → backlog-no-table' {
        New-AcProject -backlog "# Backlog`n`n還沒切。`n"
        try { Assert-AcRed (Invoke-Ac) 'backlog-no-table' '沒有表卻當成 0 項通過' } finally { Remove-Item $AcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should 'id 不合法或是 architecture、重複、container 與依賴指不到、規模亂寫 → 各自報' {
        $bl = @'
# Backlog
| feature-id | 標題 | 完成的樣子 | container | 依賴 | 規模 |
|---|---|---|---|---|---|
| architecture | x | x | api | — | 小 |
| Auth | x | x | api | — | 小 |
| a | x | x | billing | — | 小 |
| a | x | x | sms | ghost | 超大 |
| b | x | x |  | — | 小 |
'@
        New-AcProject -backlog $bl
        try {
            $r = Invoke-Ac
            foreach ($c in 'backlog-bad-id', 'backlog-duplicate-id', 'backlog-unknown-container', 'backlog-unknown-dependency', 'backlog-bad-size', 'backlog-no-container') {
                Assert-AcRed $r $c 'backlog 寫錯的那一種沒被抓到'
            }
            Assert-Match 'sms' (@($r.json.problems | Where-Object code -eq 'backlog-unknown-container' | ForEach-Object { $_.items }) -join ' ') '外部系統被當成 container 收下了'
        } finally { Remove-Item $AcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '依賴有環 → backlog-cycle' {
        New-AcProject -backlog ($AcBacklog -replace '\| web、api、db \| — \|', '| web、api、db | sms-notify |')
        try { Assert-AcRed (Invoke-Ac) 'backlog-cycle' 'walking-skeleton → sms-notify → walking-skeleton' } finally { Remove-Item $AcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '-Fresh：id 已經有目錄 → backlog-collision；不帶 -Fresh 不擋（那是開工了）' {
        New-AcProject
        Write-AcFile 'bdd-docs/auth/spec.md' "# auth —— 舊的登入需求`n"
        try {
            Assert-Equal 0 (Invoke-Ac).exit '開工的項目不該算撞名'
            Assert-AcRed (Invoke-Ac @{ Fresh = $true }) 'backlog-collision' 'S5 剛寫好，auth 卻是別的需求的目錄'
        } finally { Remove-Item $AcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '重切 backlog（-Fresh -Keep）：留下的已開工項不算撞名；新的照樣擋；留下的不見了 → backlog-keep-missing' {
        # 重切時已開工的項照原 id 留著 —— 它們本來就有目錄。只用 -Fresh 會叫 orchestrator 去改它們的 id。
        New-AcProject
        Write-AcFile 'bdd-docs/auth/spec.md' "# auth —— 登入`n"
        Write-AcFile 'bdd-docs/sms-notify/spec.md' "# sms-notify —— 舊的簡訊需求`n"
        try {
            $r = Invoke-Ac @{ Fresh = $true; Keep = 'auth' }
            Assert-AcRed $r 'backlog-collision' 'sms-notify 不是留下的，卻沒擋'
            $hit = @(@($r.json.problems | Where-Object code -eq 'backlog-collision')[0].items)
            Assert-True ('auth' -notin $hit) "留下的 auth 被當成撞名：$($hit -join ',')"
            Assert-Equal 0 (Invoke-Ac @{ Fresh = $true; Keep = 'auth,sms-notify' }).exit '兩個都是留下的，卻還是紅'
            Assert-AcRed (Invoke-Ac @{ Fresh = $true; Keep = 'auth,sms-notify,login' }) 'backlog-keep-missing' '重寫時漏掉（或改了 id）的已開工項沒被抓到'
            Assert-Equal 1 (Invoke-Ac @{ Keep = 'auth' }).exit '-Keep 沒配 -Fresh 卻沒報錯'
        } finally { Remove-Item $AcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

Describe-Suite 'architecture-check / -FeatureId 與 -Spec：從 backlog 開工、交付前核對「架構」那一行' {

    It-Should '-FeatureId：回那一項、依賴的狀態、適用的 ADR（全部＋含它的 container，不含被取代的）' {
        New-AcProject
        try {
            $r = Invoke-Ac @{ FeatureId = 'sms-notify' }
            Assert-Equal 0 $r.exit
            Assert-True $r.json.item.found
            Assert-Equal '待做' @($r.json.item.deps)[0].status
            $ids = @($r.json.item.adrs | ForEach-Object id)
            Assert-True ('ADR-0001' -in $ids) '「全部」的 ADR 沒算進來'
            Assert-True ('ADR-0003' -in $ids) '含 api 的 ADR 沒算進來'
            Assert-True ('ADR-0002' -notin $ids) '被取代的 ADR 不該適用'
            $r = Invoke-Ac @{ FeatureId = 'nope' }
            Assert-True (-not $r.json.item.found)
        } finally { Remove-Item $AcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '-Spec：列齊了 → 綠' {
        New-AcProject
        Write-AcFile 'bdd-docs/sms-notify/spec.md' "# sms-notify —— x`n- 架構：api；ADR-0001、ADR-0003`n"
        try { $r = Invoke-Ac @{ FeatureId = 'sms-notify'; Spec = $true }; Assert-Equal 0 $r.exit "stdout: $($r.stdout)" } finally { Remove-Item $AcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '-Spec：沒那一行、container 不存在、ADR 不存在、列了被取代的、漏列適用的 → 各自報' {
        New-AcProject
        Write-AcFile 'bdd-docs/sms-notify/spec.md' "# sms-notify —— x`n"
        try {
            Assert-AcRed (Invoke-Ac @{ FeatureId = 'sms-notify'; Spec = $true }) 'spec-architecture-line-missing' '沒有「架構」那一行'
            Write-AcFile 'bdd-docs/sms-notify/spec.md' "# sms-notify —— x`n- 架構：api、billing；ADR-0001、ADR-0002、ADR-0042`n"
            $r = Invoke-Ac @{ FeatureId = 'sms-notify'; Spec = $true }
            foreach ($c in 'spec-unknown-container', 'spec-adr-missing', 'spec-adr-superseded', 'spec-adr-unlisted') { Assert-AcRed $r $c '「架構」那一行寫錯的那一種沒被抓到' }
        } finally { Remove-Item $AcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '-Spec：迭代時以最後一行為準' {
        New-AcProject
        Write-AcFile 'bdd-docs/sms-notify/spec.md' "# sms-notify —— x`n- 架構：api；ADR-0001、ADR-0002`n## 迭代 2 —— y`n- 架構：api；ADR-0001、ADR-0003`n"
        try { Assert-Equal 0 (Invoke-Ac @{ FeatureId = 'sms-notify'; Spec = $true }).exit '第一次迭代引用的舊 ADR 不該擋這一次' } finally { Remove-Item $AcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '-Spec：沒有 c2-containers.md → 不適用、exit 0（沒走系統入口的專案行為不變）' {
        Remove-Item $AcRoot -Recurse -Force -ErrorAction SilentlyContinue
        Write-AcFile 'bdd-docs/f1/spec.md' "# f1 —— x`n"
        try {
            $r = Invoke-Ac @{ FeatureId = 'f1'; Spec = $true }
            Assert-Equal 0 $r.exit
            Assert-True (-not $r.json.applicable)
            Assert-True (-not (Invoke-Ac @{ Files = 'src/A.cs' }).json.applicable) '-Files 在沒有 c2 的專案也該是不適用'
        } finally { Remove-Item $AcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '-Spec：寫著「違反 ADR-…」→ spec-architecture-violation（寫明了不等於可以交付）' {
        New-AcProject
        Write-AcFile 'bdd-docs/sms-notify/spec.md' "# sms-notify —— x`n- 架構：api；ADR-0001、ADR-0003；違反 ADR-0003（同步送簡訊），要先改架構`n"
        try { Assert-AcRed (Invoke-Ac @{ FeatureId = 'sms-notify'; Spec = $true }) 'spec-architecture-violation' '違反 ADR 的做法照樣交付出去了' } finally { Remove-Item $AcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '-Spec：最後一次「## 迭代 N」底下沒有自己的那一行 → spec-architecture-line-stale' {
        New-AcProject
        Write-AcFile 'bdd-docs/sms-notify/spec.md' "# sms-notify —— x`n- 架構：api；ADR-0001、ADR-0003`n## 交付 —— 2026-11-22`n## 迭代 2 —— 改成也通知櫃檯`n- 元件規範：無`n"
        try { Assert-AcRed (Invoke-Ac @{ FeatureId = 'sms-notify'; Spec = $true }) 'spec-architecture-line-stale' '核對的是前一次迭代的那一行，卻當成這一次的' } finally { Remove-Item $AcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '-Spec：「交付」一節裡的「- 架構：通過」不算那一行' {
        # orchestrator 會把 delivery-check 的收據抄進交付；那一行被當成「架構」那一行，「通過」就成了不存在的 container。
        New-AcProject
        Write-AcFile 'bdd-docs/sms-notify/spec.md' "# sms-notify —— x`n- 架構：api；ADR-0001、ADR-0003`n## 交付 —— 2026-11-22`n- 架構：通過`n- 殘留風險：無`n"
        try { $r = Invoke-Ac @{ FeatureId = 'sms-notify'; Spec = $true }; Assert-Equal 0 $r.exit "stdout: $($r.stdout)" } finally { Remove-Item $AcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '-Spec：列到「程式位置」還是「—」的 container → spec-container-no-location；改成「無」→ 綠' {
        # 沒有人補這一格，改過的檔就永遠對不到那個 container（-Files 與交付前的覆蓋檢查都靠它）。
        New-AcProject
        Write-AcFile 'bdd-docs/walking-skeleton/spec.md' "# walking-skeleton —— x`n- 架構：web、api、db；ADR-0001、ADR-0003`n"
        try {
            $r = Invoke-Ac @{ FeatureId = 'walking-skeleton'; Spec = $true; Files = 'db/migrations/0001.sql' }
            Assert-AcRed $r 'spec-container-no-location' 'db 的程式位置沒人補，卻交付出去了'
            $p = @($r.json.problems | Where-Object code -eq 'spec-container-no-location')[0]
            Assert-Equal 'db' (@($p.items) -join ',')
            Assert-Match 'db/migrations/0001\.sql' $p.fix '沒把對不到 container 的檔列出來（orchestrator 靠它知道要填哪個目錄）'
            Write-AcFile 'bdd-docs/architecture/c2-containers.md' ($AcC2 -replace '\| 掛號、名額 \| — \|', '| 掛號、名額 | 無 |')
            Assert-Equal 0 (Invoke-Ac @{ FeatureId = 'walking-skeleton'; Spec = $true }).exit '寫了「無」（沒有自己的程式）還是紅'
        } finally { Remove-Item $AcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

Describe-Suite 'architecture-check / -Files 與 -Containers：沒有 sa-analyst 那一行可抄時算出來；交付前改過的檔都要列' {

    It-Should '-Files：照「程式位置」對到 container（最長的前綴勝）、列出適用的 ADR、印出可以抄的那一行' {
        $c2 = $AcC2 -replace '\| db \| 掛號資料庫', "| worker | 重試工作 | 簡訊重試 | .NET | 無 | backend/worker/ |`n| db | 掛號資料庫"
        New-AcProject -c2 $c2
        try {
            $r = Invoke-Ac @{ Files = 'backend\Api\Orders.cs,frontend/src/App.tsx,backend/worker/Retry.cs,README.md,bdd-docs/x/spec.md,.codex/config.toml' }
            Assert-Equal 0 $r.exit "stdout: $($r.stdout)"
            Assert-Equal '- 架構：web、api、worker；ADR-0001、ADR-0003' $r.json.query.line '全部＋含這幾個 container 的、不含被取代的'
            Assert-Equal 'worker' @($r.json.query.mapped | Where-Object file -eq 'backend/worker/Retry.cs')[0].container 'backend/ 跟 backend/worker/ 都對得上時，該取比較長的那個'
            Assert-Equal 'README.md' (@($r.json.query.unmapped) -join ',') '工作流自己的檔（bdd-docs、.codex）不該算成對不到'
            Assert-True ('db' -in @($r.json.query.pending_locations)) '程式位置還是「—」的沒列出來（那正是對不到的原因）'
        } finally { Remove-Item $AcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '-Containers：程式位置還是「—」時直接指定；Container 表沒有的 id → 紅' {
        New-AcProject
        try {
            $r = Invoke-Ac @{ Containers = 'db' }
            Assert-Equal 0 $r.exit
            Assert-Equal '- 架構：db；ADR-0001' $r.json.query.line
            Assert-AcRed (Invoke-Ac @{ Containers = 'billing' }) 'unknown-container' '不存在的 container 也照樣算出一行'
            Assert-Equal '- 架構：無；ADR 無' (Invoke-Ac @{ Files = 'README.md' }).json.query.line '一個 container 都沒動到，「全部」的 ADR 也不適用'
        } finally { Remove-Item $AcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '-Spec -Files：改過的檔落在沒列的 container → spec-container-unlisted，修法給完整的那一行；列了 → 綠' {
        New-AcProject
        Write-AcFile 'bdd-docs/sms-notify/spec.md' "# sms-notify —— x`n- 架構：api；ADR-0001、ADR-0003`n"
        try {
            $r = Invoke-Ac @{ FeatureId = 'sms-notify'; Spec = $true; Files = 'backend/Sms.cs,frontend/src/Notice.tsx' }
            Assert-AcRed $r 'spec-container-unlisted' '改到 web 卻只列了 api，交付出去了'
            $p = @($r.json.problems | Where-Object code -eq 'spec-container-unlisted')[0]
            Assert-Match 'web ← frontend/src/Notice\.tsx' (@($p.items) -join ' ')
            Assert-Match '- 架構：web、api；ADR-0001、ADR-0003' $p.fix
            Write-AcFile 'bdd-docs/sms-notify/spec.md' "# sms-notify —— x`n- 架構：web、api；ADR-0001、ADR-0003`n"
            Assert-Equal 0 (Invoke-Ac @{ FeatureId = 'sms-notify'; Spec = $true; Files = 'backend/Sms.cs,frontend/src/Notice.tsx' }).exit
        } finally { Remove-Item $AcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '-Spec -Files：有 c2 卻寫「架構：無」、改的檔落在 container 裡 → 紅' {
        New-AcProject
        Write-AcFile 'bdd-docs/sms-notify/spec.md' "# sms-notify —— x`n- 架構：無`n"
        try {
            Assert-Equal 0 (Invoke-Ac @{ FeatureId = 'sms-notify'; Spec = $true; Files = 'README.md' }).exit '只改了不屬於任何 container 的檔，「無」是對的'
            Assert-AcRed (Invoke-Ac @{ FeatureId = 'sms-notify'; Spec = $true; Files = 'backend/Sms.cs' }) 'spec-container-unlisted' '寫「無」就放行，改了 api 也看不出來'
        } finally { Remove-Item $AcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }
}
