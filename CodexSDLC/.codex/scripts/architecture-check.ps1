# architecture-check.ps1
# bdd-docs/architecture/ 的結構檢查（格式見 skill architecture-design）。系統入口每寫完一個檔跑一次；
# 從 backlog 開工時用 -FeatureId 查那一項；沒有 sa-analyst 那一行可抄時用 -Files／-Containers 算出 spec.md 的「架構」那一行；
# ⑥ delivery-check 用 -FeatureId -Spec -Files {這次改過的檔} 核對那一行。
#
# 為什麼要有它：架構檔的讀者全是冷啟動的 agent，它們只認 id。backlog 指到不存在的 container、ADR 的狀態寫成
# 「已廢止」、spec.md 漏列一份適用的 ADR —— 都不會讓任何測試變紅，只會讓 ② 拿錯的約束排做法、⑤ 照少一份的規矩審。
#
# 檢查：
#   c2-containers.md  Container 表存在、id 合法且唯一（含外部系統）、關係表兩端都是已知的 id、「程式位置」的目錄存在
#   adr/*.md          檔名 NNNN-slug.md、標題編號相同且不重複、狀態是「採用」或「被 ADR-NNNN 取代」（指得到）、
#                     container 那一行的 id 都在 c2 裡（或寫「全部」）
#   backlog.md        feature-id 合法且唯一、不是 architecture、container 與依賴都指得到、依賴沒有環、規模是小／中／大
#   -Fresh            backlog 的 feature-id 在 bdd-docs/ 底下已經有目錄 → 撞名（S5 剛寫好時用）。
#                     -Keep a,b：重切 backlog 時照原 id 留下的已開工項 —— 不算撞名，但一定要還在 backlog 裡
#   -FeatureId X      回那一項的描述、依賴與每個依賴的狀態、這幾個 container 適用的 ADR
#   -Files／-Containers（不帶 -Spec）這幾個檔照 Container 表的「程式位置」落在哪幾個 container、適用哪幾份 ADR，
#                     印出可以直接抄進 spec.md 的「架構」那一行 —— ② 跳過、bug 修復時沒有 sa-analyst 的那一行可抄
#   -Spec             （配 -FeatureId）spec.md 的「- 架構：」那一行：在、每次迭代都有自己的一行、container 存在而且
#                     「程式位置」不是「—」、ADR 存在且沒被取代、適用的都列了、沒寫著「違反」；
#                     帶 -Files 時，這幾個檔落到的 container 也都要列
# 狀態不存檔：bdd-docs/{id}/spec.md 最後一節「交付」之後沒有新的「迭代」→ 已交付；目錄在 → 進行中；否則待做。
#
# 唯讀。輸出只有 id、標題與 path。
#
# Exit: 0 = 通過（-Spec、-Files 時沒有 c2-containers.md 也算，applicable=false）；2 = 有問題（訊息附修法）；1 = 錯誤。

[CmdletBinding()]
param(
    [string]$DocsRoot = 'bdd-docs',
    [string]$FeatureId = '',
    [switch]$Spec,
    [switch]$Fresh,
    [string[]]$Keep = @(),
    [string[]]$Files = @(),
    [string[]]$Containers = @(),
    [switch]$Json
)

$ErrorActionPreference = 'Stop'

# ---- 標準 I/O：被程式呼叫時一律 UTF-8 ----
# 同一段在每一支會被程式呼叫的腳本裡各有一份（清單由 test-hook-payload.ps1 守住）。
$Utf8NoBom = [Text.UTF8Encoding]::new($false)
if ([Console]::IsOutputRedirected) { $w = [IO.StreamWriter]::new([Console]::OpenStandardOutput(), $Utf8NoBom); $w.AutoFlush = $true; [Console]::SetOut($w) }
if ([Console]::IsErrorRedirected)  { $w = [IO.StreamWriter]::new([Console]::OpenStandardError(),  $Utf8NoBom); $w.AutoFlush = $true; [Console]::SetError($w) }
function Read-StdinUtf8 {
    if ([Console]::IsInputRedirected) { return [IO.StreamReader]::new([Console]::OpenStandardInput(), $Utf8NoBom).ReadToEnd() }
    return [Console]::In.ReadToEnd()
}

$MaxItems = 8
$IdRe = '^[a-z][a-z0-9-]*$'
$Reserved = 'architecture'

function Fail-Hard([string]$msg) {
    if ($Json) { [pscustomobject]@{ passed = $false; error = $msg } | ConvertTo-Json -Compress }
    else { [Console]::Error.WriteLine("[architecture-check] $msg") }
    exit 1
}

$docs = ($DocsRoot -replace '\\', '/').TrimEnd('/')
$arch = "$docs/architecture"
$c2Path = "$arch/c2-containers.md"; $blPath = "$arch/backlog.md"; $adrDir = "$arch/adr"; $briefPath = "$arch/system-brief.md"

# 透過 `pwsh -File` 呼叫時，陣列參數會被當成單一字串傳入（-Files a.cs,b.cs → 一個元素 "a.cs,b.cs"）：統一拆逗號、去引號。
function Split-Arg([string[]]$a) {
    return @($a | ForEach-Object { $_ -split '[,、]' } | ForEach-Object { $_.Trim().Trim("'", '"').Trim() } | Where-Object { $_ })
}
$here = (Get-Location).Path
# PowerShell 的變數不分大小寫：c2 的 container 清單取名 $containers 就會蓋掉這個參數（所以那份叫 $cids）。
$Keep = @(Split-Arg $Keep); $askContainers = @(Split-Arg $Containers)
$Files = @(Split-Arg $Files | ForEach-Object {
    $f = $_
    if ([IO.Path]::IsPathRooted($f)) { $f = [IO.Path]::GetRelativePath($here, $f) }
    ($f -replace '\\', '/') -replace '^\./', ''
})
$query = -not $Spec -and ($Files.Count -or $askContainers.Count)

if ($FeatureId -and $FeatureId -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]*$') { Fail-Hard "feature-id「$FeatureId」不合法" }
if ($Spec -and -not $FeatureId) { Fail-Hard '-Spec 要配 -FeatureId' }
if ($Keep.Count -and -not $Fresh) { Fail-Hard '-Keep 要配 -Fresh' }

$problems = [Collections.Generic.List[object]]::new()
$warnings = [Collections.Generic.List[string]]::new()
function Add-Problem([string]$code, [string]$detail, [string]$fix, [string[]]$items = @()) {
    $items = @($items | Where-Object { $_ })
    $problems.Add([pscustomobject]@{ code = $code; detail = $detail; fix = $fix; items = @($items | Select-Object -First $MaxItems); omitted = [Math]::Max(0, $items.Count - $MaxItems) })
}

function Read-Text([string]$p) { return ([IO.File]::ReadAllText((Resolve-Path -LiteralPath $p).Path) -replace "`r`n", "`n") }

# 「## {標題}」底下第一張 markdown 表 → 每列一個 hashtable（key = 表頭文字）。找不到那一節回 $null。
function Get-MdTable([string]$text, [string]$heading) {
    $sec = [regex]::Match($text, "(?ms)^##[ \t]*$heading[ \t]*\n(.*?)(?=^##\s|\z)")
    if (-not $sec.Success) { return $null }
    $rows = @(); $header = $null
    foreach ($line in $sec.Groups[1].Value -split "`n") {
        $l = $line.Trim()
        if (-not $l.StartsWith('|')) { if ($header) { break } else { continue } }
        $cells = @($l.Trim('|') -split '\|' | ForEach-Object { $_.Trim().Trim('`').Trim() })
        if (-not $header) { $header = $cells; continue }
        if ($l -match '^\|[\s:|-]+\|?$') { continue }
        $row = [ordered]@{}
        for ($i = 0; $i -lt $header.Count; $i++) { $row[$header[$i]] = if ($i -lt $cells.Count) { $cells[$i] } else { '' } }
        $rows += [pscustomobject]$row
    }
    return ,$rows
}

function Split-List([string]$s) {
    if (-not $s) { return @() }
    return @($s -split '[、,，]' | ForEach-Object { $_.Trim().Trim('`').Trim() } | Where-Object { $_ -and $_ -notin '—', '-', '–', '無' })
}

function Get-Field($row, [string]$name) {
    $p = $row.PSObject.Properties | Where-Object { $_.Name -ieq $name } | Select-Object -First 1
    if ($p) { return [string]$p.Value } else { return $null }
}

# 已交付 = 有「## 交付」，而且最後一節「交付」之後沒有新開的「## 迭代 N」（迭代做到一半還是進行中）。
function Get-Status([string]$id) {
    $dir = "$docs/$id"
    if (-not (Test-Path -LiteralPath $dir -PathType Container)) { return '待做' }
    $sp = "$dir/spec.md"
    if (Test-Path -LiteralPath $sp -PathType Leaf) {
        $t = Read-Text $sp
        $lastDelivery = @([regex]::Matches($t, '(?m)^##[ \t]*交付')) | Select-Object -Last 1
        $lastIter = @([regex]::Matches($t, '(?m)^##[ \t]*迭代')) | Select-Object -Last 1
        if ($lastDelivery -and (-not $lastIter -or $lastDelivery.Index -gt $lastIter.Index)) { return '已交付' }
    }
    return '進行中'
}

# 「程式位置」一格 → 正斜線、相對工作區根目錄、不帶結尾的 /；「.」「/」= 整個工作區（空字串）。
function Convert-LocPath([string]$p) {
    $p = $p.Trim().Trim('`').Trim() -replace '\\', '/'
    if ($p -in '.', './', '/') { return '' }
    return ($p -replace '^\./', '').TrimEnd('/')
}

# ---- c2-containers.md ----
$hasC2 = Test-Path -LiteralPath $c2Path -PathType Leaf
if (($Spec -or $query) -and -not $hasC2) {
    if ($Json) { [pscustomobject]@{ passed = $true; applicable = $false } | ConvertTo-Json -Compress }
    else { "[architecture-check] 沒有 $c2Path —— 不適用（沒走過系統入口的專案不寫「架構」那一行）。" }
    exit 0
}
if (-not (Test-Path -LiteralPath $arch -PathType Container)) { Fail-Hard "沒有 $arch/ —— 系統入口（skill system-design）還沒開始" }

$cids = @(); $externals = @(); $knownIds = @{}
$locations = @{}   # container id → pending（「—」或空白：還沒建）、paths（「無」：沒有自己的程式 → 空）
if ($hasC2) {
    $c2 = Read-Text $c2Path
    $ct = Get-MdTable $c2 'Container'
    if ($null -eq $ct -or -not $ct.Count) {
        Add-Problem 'c2-no-container-table' "$c2Path 沒有「## Container」一節、或那一節沒有表" '照 skill architecture-design 的格式寫 Container 表（id｜名稱｜職責｜技術｜擁有的資料｜程式位置）'
    } else {
        $cids = @($ct | ForEach-Object { Get-Field $_ 'id' })
        foreach ($row in $ct) {
            $cid = Get-Field $row 'id'
            if (-not $cid) { continue }
            $raw = ([string](Get-Field $row '程式位置')).Trim()
            $locations[$cid] = [pscustomobject]@{ pending = ($raw -in '', '—', '-', '–'); paths = @(Split-List $raw | ForEach-Object { Convert-LocPath $_ }) }
        }
    }
    $et = Get-MdTable $c2 '外部系統'
    if ($et) { $externals = @($et | ForEach-Object { Get-Field $_ 'id' }) }
    $all = @($cids) + @($externals)
    $bad = @($all | Where-Object { $_ -cnotmatch $IdRe })
    if ($bad.Count) { Add-Problem 'c2-bad-id' 'id 要是小寫 kebab-case' '改成小寫英文、數字與 -（backlog、ADR、spec.md 都靠 id 引用）' $bad }
    $dup = @($all | Group-Object | Where-Object Count -gt 1 | ForEach-Object Name)
    if ($dup.Count) { Add-Problem 'c2-duplicate-id' 'id 重複（Container 與外部系統共用一個命名空間）' '每個 id 只出現一次' $dup }
    foreach ($i in $all) { if ($i) { $knownIds[$i] = $true } }
    $rt = Get-MdTable $c2 '關係'
    if ($rt) {
        $unk = @()
        foreach ($r in $rt) {
            foreach ($end in @((Get-Field $r '從'), (Get-Field $r '到'))) { if ($end -and -not $knownIds.ContainsKey($end)) { $unk += $end } }
        }
        $unk = @($unk | Select-Object -Unique)
        if ($unk.Count) { Add-Problem 'c2-unknown-relation' '關係表的兩端有不在 Container／外部系統表裡的 id' '補進 Container 或外部系統表，或改成已有的 id' $unk }
    }
    if (-not (Test-Path -LiteralPath $briefPath -PathType Leaf)) { $warnings.Add("沒有 $briefPath —— 架構選項的依據（範圍與品質屬性）沒有落檔") }
}
$containerSet = @{}; foreach ($c in $cids) { if ($c) { $containerSet[$c] = $true } }
$pendingIds = @($cids | Where-Object { $_ -and $locations.ContainsKey($_) -and $locations[$_].pending })
# 指到不存在的目錄：定案時先寫了「打算放的目錄」、實際建在別處，或之後搬走了 —— 改過的檔就默默對不到它。
$lostLoc = @($cids | Where-Object { $_ -and $locations.ContainsKey($_) } | ForEach-Object { $cid = $_; $locations[$cid].paths | Where-Object { $_ -and -not (Test-Path -LiteralPath (Join-Path $here $_)) } | ForEach-Object { "$cid → $_/" } })
if ($lostLoc.Count) { Add-Problem 'c2-location-not-found' 'Container 表的「程式位置」指到工作區裡不存在的目錄' '改成真的目錄（相對工作區根目錄）；還沒建的寫「—」（定案時不猜），沒有自己的程式寫「無」' $lostLoc }

# ---- 檔 → container（照「程式位置」，最長的前綴勝）----
# 工作流自己的檔不屬於任何 container（同 component-match 的排除）；沒有落在任何「程式位置」底下的，列成對不到。
$SkipPrefixes = @("$docs/", 'guidelines/', '.codex/', '.agents/')
$codeFiles = @($Files | Where-Object { $f = $_; -not @($SkipPrefixes | Where-Object { $f.StartsWith($_, [StringComparison]::OrdinalIgnoreCase) }).Count })
function Get-FileContainer([string]$f) {
    $best = $null; $bestLen = -1
    foreach ($cid in $locations.Keys) {
        foreach ($p in $locations[$cid].paths) {
            $hit = ($p -eq '') -or ($f -ieq $p) -or $f.StartsWith("$p/", [StringComparison]::OrdinalIgnoreCase)
            if ($hit -and $p.Length -gt $bestLen) { $best = $cid; $bestLen = $p.Length }
        }
    }
    return $best
}
$fileMap = @($codeFiles | ForEach-Object { [pscustomobject]@{ file = $_; container = (Get-FileContainer $_) } })
$mapped = @($fileMap | Where-Object container)
$unmapped = @($fileMap | Where-Object { -not $_.container } | ForEach-Object file)

# ---- adr/ ----
$adrs = @()
if (Test-Path -LiteralPath $adrDir -PathType Container) {
    foreach ($f in @(Get-ChildItem -LiteralPath $adrDir -Filter '*.md' -File | Sort-Object Name)) {
        $rel = "$adrDir/$($f.Name)"
        $fm = [regex]::Match($f.Name, '^(\d{4})-[a-z0-9][a-z0-9-]*\.md$')
        if (-not $fm.Success) { Add-Problem 'adr-bad-filename' 'ADR 檔名要是 NNNN-slug.md（四位數、小寫 kebab-case）' '改檔名；標題的編號跟著一起對' @($rel); continue }
        $t = Read-Text $f.FullName
        $tm = [regex]::Match($t, '(?m)^#[ \t]+ADR-(\d{4})[ \t]*[:：][ \t]*(.+?)[ \t]*$')
        $num = $fm.Groups[1].Value
        if (-not $tm.Success -or $tm.Groups[1].Value -ne $num) { Add-Problem 'adr-title-mismatch' '標題要是「# ADR-NNNN：…」，編號跟檔名相同' "第一行改成 # ADR-${num}：{決定}" @($rel) }
        # [ \t]* 而不是 \s*：「- 狀態：」後面留空時，\s* 會跨行把下一行（- 日期：…）當成狀態。
        $sm = [regex]::Match($t, '(?m)^[ \t]*[-*]?[ \t]*狀態[ \t]*[:：][ \t]*(.*?)[ \t]*$')
        $status = if ($sm.Success) { $sm.Groups[1].Value } else { '' }
        $supersededBy = $null
        if ($status -match '^被\s*ADR-(\d{4})\s*取代') { $supersededBy = $Matches[1] }
        elseif ($status -ne '採用') {
            $shown = if (-not $sm.Success) { '沒有狀態那一行' } elseif (-not $status) { '狀態是空的' } else { $status }
            Add-Problem 'adr-bad-status' '狀態只有兩種：「採用」、「被 ADR-NNNN 取代」' '改「- 狀態：」那一行；不要刪舊的 ADR，被取代的照留' @("$rel（$shown）")
        }
        $cm = [regex]::Match($t, '(?mi)^[ \t]*[-*]?[ \t]*container[ \t]*[:：][ \t]*(.*?)[ \t]*$')
        $cs = if ($cm.Success) { @(Split-List $cm.Groups[1].Value) } else { $null }
        if ($null -eq $cs -or -not $cs.Count) { Add-Problem 'adr-no-container' '少了「- container：」那一行（約束哪幾個 container；整個系統寫「全部」）' '補上那一行 —— 沒有它，算不出哪個 feature 要讀這份' @($rel) }
        $adrs += [pscustomobject]@{ num = $num; id = "ADR-$num"; title = $(if ($tm.Success) { $tm.Groups[2].Value } else { '' }); path = $rel; adopted = ($status -eq '採用'); superseded_by = $supersededBy; containers = @($cs | Where-Object { $_ }) }
    }
    $dupAdr = @($adrs | Group-Object num | Where-Object Count -gt 1 | ForEach-Object { "ADR-$($_.Name)" })
    if ($dupAdr.Count) { Add-Problem 'adr-duplicate-number' 'ADR 編號重複' '新的接在最大號後面' $dupAdr }
    $nums = @{}; foreach ($a in $adrs) { $nums[$a.num] = $true }
    $dangling = @($adrs | Where-Object { $_.superseded_by -and -not $nums.ContainsKey($_.superseded_by) } | ForEach-Object { "$($_.path) → ADR-$($_.superseded_by)" })
    if ($dangling.Count) { Add-Problem 'adr-superseded-by-unknown' '「被 ADR-NNNN 取代」指到不存在的 ADR' '先寫新的那份，或更正編號' $dangling }
    if ($hasC2) {
        $unkA = @()
        foreach ($a in $adrs) { foreach ($c in $a.containers) { if ($c -ne '全部' -and -not $containerSet.ContainsKey($c)) { $unkA += "$($a.path)：$c" } } }
        if ($unkA.Count) { Add-Problem 'adr-unknown-container' 'ADR 的 container 不在 c2-containers.md 的 Container 表裡' '改成 Container 表的 id，或寫「全部」' $unkA }
    }
}

# 這幾個 container 適用的 ADR：採用中、container 含其中之一或寫「全部」。一個 container 都沒動到 → 沒有。
function Get-ApplicableAdrs([string[]]$cs) {
    $cs = @($cs | Where-Object { $_ })
    if (-not $cs.Count) { return @() }
    return @($adrs | Where-Object { $_.adopted -and (($_.containers -contains '全部') -or @($_.containers | Where-Object { $_ -in $cs }).Count) })
}

# 可以直接抄進 spec.md 的那一行；container 照 Container 表的順序。
function Format-ArchLine([string[]]$cs) {
    $cs = @($cids | Where-Object { $_ -and $_ -in @($cs) })
    $appl = @(Get-ApplicableAdrs $cs)
    return "- 架構：$(if ($cs.Count) { $cs -join '、' } else { '無' })；$(if ($appl.Count) { @($appl | ForEach-Object id) -join '、' } else { 'ADR 無' })"
}

function Format-FileGroups($pairs, [int]$per = 2) {
    return @(@($pairs) | Group-Object container | ForEach-Object {
        "$($_.Name) ← $(@($_.Group | Select-Object -First $per | ForEach-Object file) -join '、')$(if ($_.Count -gt $per) { "（還有 $($_.Count - $per) 個檔）" })"
    })
}

# ---- backlog.md ----
$items = @()
if (Test-Path -LiteralPath $blPath -PathType Leaf) {
    if (-not $hasC2) { Add-Problem 'backlog-without-c2' "有 backlog.md 卻沒有 $c2Path" '先完成 S4（定案後由 sa-analyst 寫 c2-containers.md），再切 feature' }
    $bt = $null
    $btext = Read-Text $blPath
    # backlog 的表不在 ## 底下也可以（第一行就是 # Backlog）：取第一張表頭有 feature-id 的表。
    $hdr = [regex]::Match($btext, '(?m)^\|[^\n]*feature-id[^\n]*\|[ \t]*$')
    if ($hdr.Success) { $bt = Get-MdTable ("## T`n" + $btext.Substring($hdr.Index)) 'T' }
    if ($null -eq $bt -or -not $bt.Count) {
        Add-Problem 'backlog-no-table' "$blPath 沒有表頭含 feature-id 的表" '照 skill architecture-design 的格式寫（feature-id｜標題｜完成的樣子｜container｜依賴｜規模）'
    } else {
        foreach ($r in $bt) {
            $items += [pscustomobject]@{
                id = (Get-Field $r 'feature-id'); title = (Get-Field $r '標題'); done = (Get-Field $r '完成的樣子')
                containers = @(Split-List (Get-Field $r 'container')); deps = @(Split-List (Get-Field $r '依賴')); size = (Get-Field $r '規模')
            }
        }
        $ids = @($items | ForEach-Object id)
        $badB = @($ids | Where-Object { $_ -cnotmatch $IdRe -or $_ -eq $Reserved })
        if ($badB.Count) { Add-Problem 'backlog-bad-id' "feature-id 要是小寫 kebab-case，而且不能是 $Reserved" '改 id（bdd-docs/{feature-id}/ 就是那一項的目錄）' $badB }
        $dupB = @($ids | Group-Object | Where-Object Count -gt 1 | ForEach-Object Name)
        if ($dupB.Count) { Add-Problem 'backlog-duplicate-id' 'feature-id 重複' '每項一個 id' $dupB }
        if ($hasC2) {
            $unkC = @(); foreach ($it in $items) { foreach ($c in $it.containers) { if (-not $containerSet.ContainsKey($c)) { $unkC += "$($it.id)：$c" } } }
            if ($unkC.Count) { Add-Problem 'backlog-unknown-container' 'container 不在 c2-containers.md 的 Container 表裡' '改成 Container 表的 id（外部系統不算 container）' $unkC }
            $noC = @($items | Where-Object { -not $_.containers.Count } | ForEach-Object id)
            if ($noC.Count) { Add-Problem 'backlog-no-container' '沒寫落在哪個 container' '每項至少一個 container id' $noC }
        }
        $idSet = @{}; foreach ($i in $ids) { if ($i) { $idSet[$i] = $true } }
        $unkD = @(); foreach ($it in $items) { foreach ($d in $it.deps) { if (-not $idSet.ContainsKey($d)) { $unkD += "$($it.id) → $d" } } }
        if ($unkD.Count) { Add-Problem 'backlog-unknown-dependency' '依賴指到 backlog 裡沒有的 feature-id' '改成 backlog 裡的 id；沒有依賴寫「—」' $unkD }
        # 環：DFS，三色標記。
        $color = @{}; $cycle = $null
        $depMap = @{}; foreach ($it in $items) { if ($it.id) { $depMap[$it.id] = @($it.deps | Where-Object { $idSet.ContainsKey($_) }) } }
        function Visit([string]$n, [string[]]$stack) {
            if ($script:cycle) { return }
            $color[$n] = 1
            foreach ($d in $depMap[$n]) {
                if ($color[$d] -eq 1) { $script:cycle = (@($stack) + $n + $d) -join ' → '; return }
                if (-not $color[$d]) { Visit $d (@($stack) + $n) }
            }
            $color[$n] = 2
        }
        foreach ($n in $depMap.Keys) { if (-not $color[$n]) { Visit $n @() } }
        if ($cycle) { Add-Problem 'backlog-cycle' '依賴有環 —— 沒有一項能先做' '拆掉其中一條依賴，或把那幾項併成一項' @($cycle) }
        $badS = @($items | Where-Object { $_.size -notin '小', '中', '大' } | ForEach-Object { "$($_.id)（$($_.size)）" })
        if ($badS.Count) { Add-Problem 'backlog-bad-size' '規模只有小／中／大' '改成其中之一' $badS }
        $large = @($items | Where-Object size -eq '大' | ForEach-Object id)
        if ($large.Count) { $warnings.Add("規模「大」的還要再切：$($large -join '、')") }
        if ($Fresh) {
            $hit = @($ids | Where-Object { $_ -and $_ -notin $Keep -and (Test-Path -LiteralPath "$docs/$_" -PathType Container) })
            if ($hit.Count) { Add-Problem 'backlog-collision' 'feature-id 跟 bdd-docs/ 底下已經有的目錄撞名' '換一個 id —— 那個目錄是別的需求的（重切 backlog 時照原 id 留下的已開工項，用 -Keep 列出來）' $hit }
            $gone = @($Keep | Where-Object { $_ -notin $ids })
            if ($gone.Count) { Add-Problem 'backlog-keep-missing' '-Keep 列的已開工項不在新的 backlog 裡（改了 id，或重寫時漏了那一列）' '照原 id 放回去 —— 它的 bdd-docs/{id}/ 還在，id 一改就對不上它的進度' $gone }
        }
        foreach ($it in $items) { $it | Add-Member -NotePropertyName status -NotePropertyValue $(if ($it.id -cmatch $IdRe) { Get-Status $it.id } else { '' }) }
        $statusOf = @{}; foreach ($it in $items) { if ($it.id) { $statusOf[$it.id] = $it.status } }
        foreach ($it in $items) {
            $ready = $it.status -eq '待做' -and -not @($it.deps | Where-Object { $statusOf[$_] -ne '已交付' }).Count
            $it | Add-Member -NotePropertyName ready -NotePropertyValue $ready
        }
    }
}

# ---- -FeatureId：那一項 ----
$item = $null
if ($FeatureId) {
    $it = @($items | Where-Object id -ceq $FeatureId)[0]
    if ($it) {
        $item = [pscustomobject]@{
            found = $true; id = $it.id; title = $it.title; done = $it.done; containers = $it.containers; size = $it.size
            deps = @($it.deps | ForEach-Object { $d = $_; [pscustomobject]@{ id = $d; status = $(if ($d -cmatch $IdRe) { Get-Status $d } else { '' }) } })
            adrs = @(Get-ApplicableAdrs $it.containers | ForEach-Object { [pscustomobject]@{ id = $_.id; title = $_.title; path = $_.path } })
            line = (Format-ArchLine $it.containers)
        }
    } else {
        $item = [pscustomobject]@{ found = $false; id = $FeatureId }
    }
}

# ---- -Files／-Containers（不帶 -Spec）：算出「架構」那一行 ----
$queryInfo = $null
if ($query) {
    $unkQ = @($askContainers | Where-Object { -not $containerSet.ContainsKey($_) })
    if ($unkQ.Count) { Add-Problem 'unknown-container' '-Containers 給了 Container 表裡沒有的 id' '改成 c2-containers.md 的 Container 表裡的 id（外部系統不算 container）' $unkQ }
    $qcs = @(@($mapped | ForEach-Object container) + @($askContainers | Where-Object { $containerSet.ContainsKey($_) }))
    $qcs = @($cids | Where-Object { $_ -and $_ -in $qcs })
    $queryInfo = [pscustomobject]@{
        containers = $qcs
        adrs = @(Get-ApplicableAdrs $qcs | ForEach-Object { [pscustomobject]@{ id = $_.id; title = $_.title; path = $_.path } })
        line = (Format-ArchLine $qcs)
        mapped = @($mapped); unmapped = @($unmapped); pending_locations = @($pendingIds)
    }
}

# ---- -Spec：spec.md 的「架構」那一行 ----
$specInfo = $null
if ($Spec) {
    $sp = "$docs/$FeatureId/spec.md"
    if (-not (Test-Path -LiteralPath $sp -PathType Leaf)) { Fail-Hard "找不到 $sp" }
    # 「交付」一節不算：那裡可能抄了 delivery-check 的「架構：通過」。拿掉之後「架構」那幾行與「迭代」標題的先後不變。
    $stext = [regex]::Replace((Read-Text $sp), '(?ms)^##[ \t]*交付[^\n]*\n.*?(?=^##\s|\z)', '')
    $lm = @([regex]::Matches($stext, '(?m)^[ \t]*[-*]?[ \t]*架構[ \t]*[:：][ \t]*(.+?)[ \t]*$'))
    $lastIter = @([regex]::Matches($stext, '(?m)^##[ \t]*迭代[^\n]*')) | Select-Object -Last 1
    $specInfo = [ordered]@{ path = $sp; line = $null; containers = @(); adrs = @(); applicable_adrs = @(); touched = @() }
    if (-not $lm.Count) {
        Add-Problem 'spec-architecture-line-missing' "$sp 沒有「- 架構：」那一行" "在做法底下寫「- 架構：{container id}；{適用的 ADR}」（skill spec-authoring；沒有 sa-analyst 那一行可抄 → architecture-check.ps1 -Files {要改的檔}）—— implementer 與 reviewer 照那一行讀 ADR"
    } else {
        $last = $lm[-1]   # 迭代時以最後一次為準
        $line = $last.Groups[1].Value
        $specInfo.line = $line
        if ($lastIter -and $lastIter.Index -gt $last.Index) {
            Add-Problem 'spec-architecture-line-stale' "「$($lastIter.Value.Trim())」底下沒有「架構」那一行 —— 核對到的是前一次迭代的" '在這一次的「## 迭代 N」底下寫這次的「- 架構：」—— 每次迭代動到的 container 不一定一樣'
        }
        if ($line -match '違反') {
            Add-Problem 'spec-architecture-violation' '「架構」那一行寫著「違反」—— 違反 ADR 的做法不是寫明了就能交付' '先照 skill system-design 的「架構變更」問使用者：改架構（新 ADR 取代舊的，這一行改列新的）或改做法（交回 implementer，mode: fix）' @($line)
        }
        $parts = $line -split '[；;]', 2
        $cs = @(Split-List $parts[0])
        $refs = @([regex]::Matches($line, 'ADR-(\d{4})') | ForEach-Object { $_.Groups[1].Value } | Select-Object -Unique)
        $specInfo.containers = $cs
        $specInfo.adrs = @($refs | ForEach-Object { "ADR-$_" })
        if ($cs.Count -or $refs.Count) {
            $unk = @($cs | Where-Object { -not $containerSet.ContainsKey($_) })
            if ($unk.Count) { Add-Problem 'spec-unknown-container' '「架構」那一行的 container 不在 c2-containers.md 裡' '改成 Container 表的 id' $unk }
            $byNum = @{}; foreach ($a in $adrs) { $byNum[$a.num] = $a }
            $miss = @($refs | Where-Object { -not $byNum.ContainsKey($_) } | ForEach-Object { "ADR-$_" })
            if ($miss.Count) { Add-Problem 'spec-adr-missing' '「架構」那一行列了不存在的 ADR' '更正編號' $miss }
            $sup = @($refs | Where-Object { $byNum.ContainsKey($_) -and -not $byNum[$_].adopted } | ForEach-Object { "ADR-$_$(if ($byNum[$_].superseded_by) { "（被 ADR-$($byNum[$_].superseded_by) 取代）" })" })
            if ($sup.Count) { Add-Problem 'spec-adr-superseded' '「架構」那一行列了已被取代的 ADR —— 這次是照舊規矩做、照舊規矩審的' '換成取代它的那一份；實作跟新的那份不符就交回 implementer（mode: fix）' $sup }
            $appl = @(Get-ApplicableAdrs $cs)
            $specInfo.applicable_adrs = @($appl | ForEach-Object id)
            $unlisted = @($appl | Where-Object { $_.num -notin $refs } | ForEach-Object { "$($_.id)：$($_.title)" })
            if ($unlisted.Count) { Add-Problem 'spec-adr-unlisted' '這幾份 ADR 約束這次動到的 container，「架構」那一行沒列 —— 沒有人照它寫、也沒有人照它審' '補進那一行；reviewer 沒照它審過就交回 reviewer（mode: code）再審一次' $unlisted }
        }
        # 「程式位置」還是「—」：改過的檔對不到它，下一個碰到它的 feature 也核對不到。第一個建它的 feature 交付時補。
        $pend = @($cs | Where-Object { $_ -in $pendingIds })
        if ($pend.Count) {
            $hint = if ($unmapped.Count) { "。這次改過、對不到任何 container 的檔：$(@($unmapped | Select-Object -First 3) -join '、')$(if ($unmapped.Count -gt 3) { '…' })" } else { '' }
            Add-Problem 'spec-container-no-location' 'Container 表裡這幾個 container 的「程式位置」還是「—」—— 改過的檔對不到它們，之後的 feature 也核對不到' "這次建了它的程式 → 把 $c2Path 那一格改成那個目錄（相對工作區根目錄）；它本來就沒有自己的程式（託管的 DB、現成的 MQ）→ 寫「無」。改完再跑一次，不用回審$hint" $pend
        }
        # 這次改過的檔落在哪幾個 container：沒列的那幾個，它們的 ADR 沒有人照著寫、也沒有人照著審。
        $touched = @($mapped | Where-Object { $_.container -notin $cs })
        $specInfo.touched = @($mapped | ForEach-Object container | Select-Object -Unique)
        if ($touched.Count) {
            $suggest = Format-ArchLine (@($cs) + @($touched | ForEach-Object container))
            Add-Problem 'spec-container-unlisted' '這次改過的檔落在這幾個 container，「架構」那一行沒列 —— 它們適用的 ADR 沒有人照著寫、也沒有人照著審' "那一行改成「$suggest」；reviewer 沒照新列進來的 ADR 審過 → 交回 reviewer（mode: code）再審一次。這些檔不是這次改的（前一個 feature 還沒 commit）→ 請使用者先 commit 那一個，再跑一次" (Format-FileGroups $touched)
        }
    }
}

$passed = $problems.Count -eq 0
$summary = [pscustomobject]@{
    containers = $cids.Count; externals = $externals.Count
    adrs = $adrs.Count; adopted = @($adrs | Where-Object adopted).Count
    backlog = $items.Count
    delivered = @($items | Where-Object status -eq '已交付').Count
    in_progress = @($items | Where-Object status -eq '進行中').Count
    todo = @($items | Where-Object status -eq '待做').Count
}

if ($Json) {
    [pscustomobject]@{
        passed = $passed; applicable = $true; summary = $summary
        items = @($items | ForEach-Object { [pscustomobject]@{ id = $_.id; title = $_.title; status = $_.status; ready = $_.ready; containers = $_.containers; deps = $_.deps } })
        item = $item; query = $queryInfo; spec = $(if ($specInfo) { [pscustomobject]$specInfo } else { $null })
        problems = @($problems); warnings = @($warnings)
    } | ConvertTo-Json -Depth 6 -Compress
} else {
    if ($passed) {
        "[architecture-check] OK — $($summary.containers) 個 container、$($summary.externals) 個外部系統、ADR $($summary.adrs) 份（採用 $($summary.adopted)）、backlog $($summary.backlog) 項（已交付 $($summary.delivered)、進行中 $($summary.in_progress)、待做 $($summary.todo)）。"
    } else {
        [Console]::Error.WriteLine("[architecture-check] $($problems.Count) 項沒過：")
        foreach ($p in $problems) {
            [Console]::Error.WriteLine("  - $($p.code)：$($p.detail)")
            foreach ($i in $p.items) { [Console]::Error.WriteLine("      $i") }
            if ($p.omitted) { [Console]::Error.WriteLine("      …還有 $($p.omitted) 項") }
            [Console]::Error.WriteLine("    fix: $($p.fix)")
        }
    }
    foreach ($w in $warnings) { "  ! $w" }
    if ($item) {
        if (-not $item.found) { if (-not $Spec) { "  $FeatureId 不在 backlog 裡 —— 不是 backlog 的 feature：用 -Files {要改的檔}（或 -Containers {id}）算「架構」那一行。" } }
        else {
            "  $($item.id)：$($item.title) —— $($item.done)"
            "    container：$($item.containers -join '、')；規模：$($item.size)"
            "    依賴：$(if ($item.deps.Count) { @($item.deps | ForEach-Object { "$($_.id)（$($_.status)）" }) -join '、' } else { '無' })"
            "    適用的 ADR：$(if ($item.adrs.Count) { @($item.adrs | ForEach-Object { "$($_.id) $($_.title)" }) -join '；' } else { '無' })"
            "    spec.md 的「架構」那一行（改到別的 container 再加）：$($item.line)"
        }
    }
    if ($queryInfo) {
        if ($mapped.Count) { "  落在：$((Format-FileGroups $mapped) -join '；')" }
        if ($unmapped.Count) {
            "  對不到 container：$(@($unmapped | Select-Object -First 5) -join '、')$(if ($unmapped.Count -gt 5) { "（還有 $($unmapped.Count - 5) 個）" })$(if ($pendingIds.Count) { " —— 程式位置還是「—」的：$($pendingIds -join '、')；是它們的就改用 -Containers" })"
        }
        "  spec.md 的「架構」那一行："
        "  $($queryInfo.line)"
    }
    if (-not $FeatureId -and -not $queryInfo -and $items.Count) {
        "  backlog："
        foreach ($it in $items) { "    - $($it.id)（$($it.status)）$($it.title)$(if ($it.deps.Count) { "；依賴 $($it.deps -join '、')" })" }
        $readyIds = @($items | Where-Object ready | ForEach-Object id)
        if ($readyIds.Count) { "  可以開工（依賴都交付了）：$($readyIds -join '、')" }
    }
}
exit $(if ($passed) { 0 } else { 2 })
