# lib/guidelines.ps1
# guidelines/ 的條文：有哪幾份、各自什麼時候讀、每一條 MUST／SHOULD 的編號（5.3.0）。
#
# 為什麼要編號：規範只在 implementer 動手前讀一次，寫到後面就被沖淡 —— 事後被問「為什麼沒照這條」，它又認得出來。
# 缺的是「逐條對照」那一步。reviewer 照編號在 review.md 寫「## 規範核對」（每一條 MUST 一行判定），delivery-check
# 照同一份編號核對有沒有每條都判過；判得對不對是 reviewer 的事，「有沒有逐條看」是機械查得出來的。
#
# 編號照位置：每份檔裡 MUST 那幾節的頂層條目依序是 #M1、#M2…，其餘（SHOULD 與沒標 MUST／SHOULD 的標題）是 #S1、#S2…。
# 規範檔改了、條目換了位置，編號跟著變 —— 一個需求從審核到交付之間不改規範就對得上，對不上時 delivery-check 列出缺哪幾條、
# 重審一次就好。不要求使用者自己編號：那是再多一份要維護、會走鐘的東西。
#
# 讀取對象（implementer／reviewer／sa-analyst 的「專案規範」與 guidelines-guide.md 的表是同一份）：
#   coding.md、testing.md、其他檔名的頂層 .md → 每次讀（5.3.0 起其他檔名也讀；以前沒有 agent 提到檔名就沒人讀，而且完全靜默）
#   sql.md、api.md、frontend.md             → 改動碰到那個領域才讀
#   components/*.md                         → spec.md「元件規範」那一行列了才讀（lib/components.ps1）
# README.md 是寫給人看的；子目錄（components/ 以外）與不是 .md 的檔沒有人讀（agent-lint 檢查 8 會提出）。
#
# 給 guideline-must.ps1、delivery-check（第 7 項）與 agent-lint（檢查 8）用。只定義函式，dot-source 沒有副作用。

$GuidelineFixed = [ordered]@{
    'coding.md'   = [pscustomobject]@{ category = 'always';      when = '每次讀' }
    'testing.md'  = [pscustomobject]@{ category = 'always';      when = '每次讀' }
    'sql.md'      = [pscustomobject]@{ category = 'conditional'; when = '動到查詢或 schema 時讀' }
    'api.md'      = [pscustomobject]@{ category = 'conditional'; when = '動到對外 API 時讀' }
    'frontend.md' = [pscustomobject]@{ category = 'conditional'; when = '涉及前端時讀' }
}
# 寫在「這裡不管的事」底下、卻像規範的條目（只看條目的第一行：範例檔那一節的續行會提到「上面 MUST 的第三條」）
$GuidelineObligationRe = '不得|必須|禁止|嚴禁|一律|務必|【強制】|【强制】|\bMUST\b'
# 公司規範常見的強制標記：放在 ## MUST 以外的地方就只會被當成 SHOULD
$GuidelineMustTagRe = '【強制】|【强制】|（強制）|\(強制\)'
# agent 不會讀、但常被直接丟進 guidelines/ 的文件格式（圖片等附件不報）
$GuidelineDocExtRe = '(?i)\.(docx?|pdf|txt|rtf|odt|xlsx?|pptx?|html?|adoc|rst|wiki)$'

function Format-GuidelineText([string]$s) {
    $t = (($s -replace '\*\*|__', '') -replace '\s+', ' ').Trim()
    if ($t.Length -gt 60) { $t = $t.Substring(0, 60) + '…' }
    return $t
}

# 一份規範檔 → { must = @(條目); should = @(條目); excluded = @(像規範卻寫在「不管」那一節的); tagOutside = @(標【強制】卻不在 MUST 的) }
# 條目 = { id; text; line }。$idPrefix 是編號前面那段（coding.md、components/kafka.md）。
function Read-GuidelineItems([string]$path, [string]$idPrefix) {
    $lines = @(([IO.File]::ReadAllText($path) -replace "`r`n", "`n") -split "`n")
    $must = [Collections.Generic.List[object]]::new()
    $should = [Collections.Generic.List[object]]::new()
    $excluded = [Collections.Generic.List[object]]::new()
    $tagOutside = [Collections.Generic.List[object]]::new()
    $start = 0
    # 元件規範的檔頭（--- applies-when … ---）不是條文
    if ($lines.Count -and $lines[0].Trim() -eq '---') {
        for ($k = 1; $k -lt $lines.Count; $k++) { if ($lines[$k].Trim() -eq '---') { $start = $k + 1; break } }
    }
    $kind = 'should'; $heading = ''; $inFence = $false
    for ($i = $start; $i -lt $lines.Count; $i++) {
        $line = $lines[$i]
        if ($line -match '^\s*(```|~~~)') { $inFence = -not $inFence; continue }
        if ($inFence) { continue }
        $h = [regex]::Match($line, '^##\s+(.+?)\s*#*\s*$')
        if ($h.Success) {
            $heading = $h.Groups[1].Value.Trim()
            # 沒標 MUST／SHOULD 的標題一律當 SHOULD（guidelines-guide.md）；標題含「不管」的那一節是說明，不是規範
            $kind = if ($heading -match '^(?i:MUST)\b') { 'must' } elseif ($heading -match '不管') { 'excluded' } else { 'should' }
            continue
        }
        $m = [regex]::Match($line, '^(?:[-*+]|\d+[.)])\s+(.+)$')
        if (-not $m.Success) { continue }
        $raw = $m.Groups[1].Value
        $text = Format-GuidelineText $raw
        switch ($kind) {
            'must' { $must.Add([pscustomobject]@{ id = "$idPrefix#M$($must.Count + 1)"; text = $text; line = $i + 1 }) }
            'should' {
                $item = [pscustomobject]@{ id = "$idPrefix#S$($should.Count + 1)"; text = $text; line = $i + 1 }
                $should.Add($item)
                if ($raw -match $GuidelineMustTagRe) { $tagOutside.Add($item) }
            }
            'excluded' { if ($raw -cmatch $GuidelineObligationRe) { $excluded.Add([pscustomobject]@{ heading = $heading; text = $text; line = $i + 1 }) } }
        }
    }
    return [pscustomobject]@{ must = @($must); should = @($should); excluded = @($excluded); tagOutside = @($tagOutside) }
}

# guidelines/ 頂層的規範檔（README.md 除外），固定檔名照 $GuidelineFixed 的順序在前、其他檔名照字母序在後。
function Get-GuidelineFiles([string]$dir) {
    if (-not (Test-Path -LiteralPath $dir -PathType Container)) { return @() }
    $all = @(Get-ChildItem -LiteralPath $dir -Filter '*.md' -File | Where-Object { $_.Name -ne 'README.md' })
    $out = @()
    foreach ($name in $GuidelineFixed.Keys) {
        $f = @($all | Where-Object { $_.Name -eq $name })[0]
        if ($f) { $out += [pscustomobject]@{ file = $f.Name; path = $f.FullName; category = $GuidelineFixed[$name].category; when = $GuidelineFixed[$name].when } }
    }
    foreach ($f in @($all | Where-Object { -not $GuidelineFixed.Contains($_.Name) } | Sort-Object Name)) {
        $out += [pscustomobject]@{ file = $f.Name; path = $f.FullName; category = 'always'; when = '每次讀（團隊自己加的檔名）' }
    }
    return $out
}

# 這次要核對的那幾份：頂層的每一份，加上 $componentNames（spec.md「元件規範」那一行列的、真的存在的）。
# 每一份帶上 Read-GuidelineItems 的結果。
function Get-GuidelineCatalog([string]$dir, [string[]]$componentNames = @()) {
    $out = @()
    foreach ($g in @(Get-GuidelineFiles $dir)) {
        $items = Read-GuidelineItems $g.path $g.file
        $out += [pscustomobject]@{ file = $g.file; path = $g.path; category = $g.category; when = $g.when; must = $items.must; should = $items.should; excluded = $items.excluded; tagOutside = $items.tagOutside }
    }
    foreach ($n in @($componentNames | Where-Object { $_ } | Sort-Object -Unique)) {
        $p = Join-Path (Join-Path $dir 'components') $n
        if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { continue }
        $items = Read-GuidelineItems $p "components/$n"
        $out += [pscustomobject]@{ file = "components/$n"; path = (Resolve-Path -LiteralPath $p).Path; category = 'component'; when = 'spec.md 的「元件規範」列了'; must = $items.must; should = $items.should; excluded = $items.excluded; tagOutside = $items.tagOutside }
    }
    return $out
}

# review.md 的「## 規範核對」→ { found; ids = @{ 編號 = 判定 }; files = @{ 檔名 = 判定 } }
# 一行一條：`- coding.md#M1：符合`、`- coding.md#M2：違反 —— 發現 3`；sql／api／frontend 整份不適用寫 `- sql.md：不適用 —— 理由`。
function Read-GuidelineChecks([string]$text) {
    $ids = @{}; $files = @{}; $in = $false; $found = $false
    foreach ($line in ($text -replace "`r`n", "`n") -split "`n") {
        if ($line -match '^##\s') { $in = $line -match '^##\s*規範核對'; if ($in) { $found = $true }; continue }
        if (-not $in) { continue }
        $m = [regex]::Match($line, '^\s*[-*]\s*`?([^\s`：:]+?)`?\s*[：:]\s*(符合|不適用|違反)')
        if (-not $m.Success) { continue }
        $key = $m.Groups[1].Value
        if ($key -match '#[MS]\d+$') { $ids[$key] = $m.Groups[2].Value } else { $files[$key] = $m.Groups[2].Value }
    }
    return [pscustomobject]@{ found = $found; ids = $ids; files = $files }
}

# review.md「## 發現」裡 [建議] 引用的 SHOULD 編號 → @({ id; text })。那是這一版交出去時沒照做的 SHOULD，⑥ 要列給使用者。
function Get-GuidelineDeviations([string]$text) {
    $out = @(); $in = $false; $seen = @{}
    foreach ($line in ($text -replace "`r`n", "`n") -split "`n") {
        if ($line -match '^##\s') { $in = $line -match '^##\s*發現'; continue }
        if (-not $in -or $line -notmatch '^\s*\d+\.\s*\[建議\]') { continue }
        foreach ($m in [regex]::Matches($line, '((?:components/)?[\w.-]+\.md#S\d+)')) {
            $id = $m.Groups[1].Value
            if ($seen.ContainsKey($id)) { continue }
            $seen[$id] = $true
            $out += [pscustomobject]@{ id = $id; text = (($line -replace '^\s*\d+\.\s*\[建議\]\s*', '').Trim()) }
        }
    }
    return $out
}
