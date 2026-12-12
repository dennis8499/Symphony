# gherkin-check.ps1
# `.feature` 對 spec.md 的機械檢查 —— reviewer 的必修項裡不需要判斷的那幾項，改由這支腳本當 oracle。
#
# 為什麼要機械化：這幾項以前由 reviewer 逐字人工比對，比錯或漏比要花掉一輪修正（implementer ＋ reviewer 各一次冷啟動），
# 而它們全部判得出對錯：
#   1. 逐字：spec.md 的 Gherkin 區塊（有 `## 迭代 N` 時只比那一次）裡每一個步驟，都原字出現在 .feature 對應的 scenario
#      （或 Background）裡。使用者批准的是那些字，QA 拿到的也該是那些字。
#      同一次迭代可以有好幾個區塊（後端 HTTP API 一個、前端瀏覽器 UI 一個），各自落成一份 .feature：每份 .feature 只比它
#      對到的那幾個區塊 —— 靠情境標題對，所以標題不能跨區塊重複（重複了是 spec 的問題，回 ③）。以前把同一次的區塊全部
#      併起來比：前後端兩份 .feature 都被要求含全部情境，各自報另一層的「缺漏」。
#      -AllFeatures（delivery-check 用：給的就是這個 feature-id 的全部 .feature）另外要求每個區塊都有一份 .feature 涵蓋 ——
#      少落一層的 .feature，逐份比是比不出來的。不含這次任何情境的那幾份（前幾次迭代的）這時只驗第 2–5 項。
#   2. 既有的不動：跟 git HEAD 的版本比，既有 scenario 沒被刪、既有 step 的措辭沒被改 —— 除非這次迭代的區塊明講要改那一條
#      （同名 scenario）。那個檔是 QA 的工作區，刪掉的 scenario 不會有任何測試變紅。
#      限制：這套流程不 commit，所以只比得到 HEAD 那一份；HEAD 之後、還沒 commit 的舊改動不在比對範圍內。
#   3. 不略過：.feature 裡沒有 @ignore／@skip／@wip；給了 -TestResults（TRX 或 JUnit XML）時，skipped 也必須是 0。
#   給了 -TestResults 時另外兩項（一條驗收條件要「有測試、測試通過、而且是現在這份程式碼跑出來的」才算完成）：
#   4. 逐條通過：這次迭代的每一條 scenario，在結果檔裡都找得到對應的 test case，而且全部 passed。只看 skipped 總數的話，
#      某條 scenario 根本沒產生測試（step 沒繫結、檔案沒被編進測試專案）時結果檔照樣乾淨。
#      對應方式：標題與 test 名稱都只留字母和數字、不分大小寫後，相等或以標題開頭（Outline 的每一列）。Reqnroll 的方法名
#      （PascalCase）、xUnit 的 DisplayName、MSTest 的 Description、Cucumber JUnit 的 testcase name 都對得上；
#      JS 的 runner 把 feature 接在前面（playwright-bdd、vitest、jest-cucumber），另外切掉再比（見 Get-NameKeys）。
#      **前幾次迭代**的 scenario（.feature 裡有、這次的區塊沒有的）也一樣驗：這次改了共用的 step 或繫結，它們不再產生測試時，
#      全套照樣是綠的。所以結果檔要是全套測試的，不是只跑這次那幾條的。標了 @manual 的（QA 手動測）不要求有測試，有就要通過。
#   5. 不過期：結果檔要比這次改過的檔（.feature、工作區底下每個 git repo 裡改過或新增的檔；bdd-docs/ 與建置輸出除外）新。
#      先跑測試、後改程式的舊結果檔，數字再好看也不是現在這份程式碼的結果。
#      拿來比時間的是**對到這份 .feature 情境的那幾份**結果檔（以前取全部結果檔裡最舊的：前端的 JUnit 明明最新，也會被後端
#      較早的 TRX 拖成過期）。改過的檔照樣看整個工作區，這是刻意的，而且不對稱：後端改了，接真實後端的 UI 測試就不算數；
#      前端改了通常不影響後端，但共用的契約、型別分不出來 —— 寧可多跑一次。前後端都做完後，兩套都重跑。
#   6. 驗收方式（驗收層是 UI 才要）：③ 跟使用者確認「用什麼驗」，寫成驗收層底下一行
#        驗收方式：{工具}｜{瀏覽器／project}｜{尺寸或輸入方式}｜後端：{真實／替身（依據）}
#      沒寫、少欄、瀏覽器層寫了元件測試工具 → 違規（spec 的問題，回 ③）。給了 -TestResults 時再對結果檔：
#      Playwright → 這次迭代的每條 scenario，在宣告的**每一個** project 都要有通過的 test case（JUnit 的 testsuite hostname
#      就是 project 名稱，2026-11 以 @playwright/test 1.65 實測）；Vitest → 對到的 test case 要出自 Vitest 的 JUnit
#      （根節點 name 是 vitest tests，vitest 5.1 實測）。其他工具、尺寸與後端那兩欄結果檔看不出來，交給 reviewer 對測試碼；
#      JUnit 也看不出測試有沒有真的開頁面 —— 同上。
#      同一次迭代有好幾個區塊時，每個區塊讀自己底下那一行（Get-BlockField）。以前取整段的最後一行，每個區塊都拿到最後一個
#      區塊的層：後端的 HTTP 測試被要 Chromium 的證據；區塊順序反過來，UI 那一份的檢查整個關掉 —— 假綠燈。
#
# spec.md 從 .feature 第一個 `# feature-id: {id}` 找回 bdd-docs/{id}/spec.md（③ 規定 Gherkin 區塊第一行就是它）。
# 唯讀：不寫任何檔。DLP：只回步驟文字與行號（步驟文字本來就是使用者確認過、要交給 QA 的東西）。
#
# Exit: 0 = 通過；2 = 有違規；1 = 找不到 spec、讀不到檔等錯誤。

[CmdletBinding()]
param(
    [Parameter(Mandatory)][string[]]$Feature,
    [string]$Spec,                       # 不給就從 .feature 的 # feature-id: 推
    [int]$Iteration = 0,                 # 0 = spec.md 最後一次迭代
    [string[]]$TestResults = @(),        # 選用：TRX（dotnet test --logger trx）或 JUnit XML（surefire／gradle）
    [string]$DocsRoot = 'bdd-docs',
    [switch]$AllFeatures,                # 給的 -Feature 就是這個 feature-id 的全部 .feature（delivery-check）：每個區塊都要有一份涵蓋
    [switch]$Json
)

$ErrorActionPreference = 'Stop'
$Utf8NoBom = [Text.UTF8Encoding]::new($false)
if ([Console]::IsOutputRedirected) { $w = [IO.StreamWriter]::new([Console]::OpenStandardOutput(), $Utf8NoBom); $w.AutoFlush = $true; [Console]::SetOut($w) }
if ([Console]::IsErrorRedirected)  { $w = [IO.StreamWriter]::new([Console]::OpenStandardError(),  $Utf8NoBom); $w.AutoFlush = $true; [Console]::SetError($w) }

# 關鍵字：英文 ＋ zh-TW（Gherkin i18n）。* 也是步驟。
$StepRe     = '^\s*(Given|When|Then|And|But|\*|假如|假設|假定|當|那麼|而且|並且|同時|但是)\s+\S'
$ScenarioRe = '^\s*(Scenario Outline|Scenario Template|Scenario|Example|場景大綱|劇本大綱|場景|劇本)\s*:\s*(.*)$'
$BackRe     = '^\s*(Background|背景)\s*:'
$SkipTagRe  = '(?i)(^|\s)@(ignore|ignored|skip|skipped|wip|pending)\b'
$ManualTagRe = '(?i)(^|\s)@manual\b'   # QA 手動測的 scenario：本來就沒有自動化測試，前幾次迭代的那幾條不要求結果檔裡有

. (Join-Path $PSScriptRoot 'lib/workspace-repos.ps1')
$WsRepos = $null   # 給了 -TestResults（第 5 項要用）才找

function Norm([string]$s) { return ($s -replace '\s+', ' ').Trim() }

# Gherkin 文字 → { background = @(步驟); scenarios = ordered{ 標題 = @(步驟) }; tags = @(標題 → 標籤行) }
function Read-Gherkin([string]$text) {
    $bg = [Collections.Generic.List[string]]::new()
    $sc = [ordered]@{}
    $skipped = @(); $manual = @()
    $cur = $null; $inBg = $false; $pendingTags = ''
    $inDoc = $false; $skipAll = $false
    foreach ($raw in ($text -replace "`r`n", "`n") -split "`n") {
        $line = $raw.Trim()
        if ($line -match '^("""|```)') { $inDoc = -not $inDoc; continue }
        if ($inDoc -or -not $line -or $line.StartsWith('#')) { continue }
        if ($line.StartsWith('@')) { $pendingTags += " $line"; continue }
        if ($line -match $BackRe) { $inBg = $true; $cur = $null; $pendingTags = ''; continue }
        $m = [regex]::Match($line, $ScenarioRe)
        if ($m.Success) {
            $title = Norm $m.Groups[2].Value
            $inBg = $false
            $cur = [Collections.Generic.List[string]]::new()
            $sc[$title] = $cur
            if ($skipAll -or $pendingTags -match $SkipTagRe) { $skipped += $title }
            if ($pendingTags -match $ManualTagRe) { $manual += $title }
            $pendingTags = ''
            continue
        }
        if ($line -match '^\s*(Feature|功能)\s*:' -and $pendingTags -match $SkipTagRe) { $skipAll = $true }
        if ($line -match '^\s*(Feature|功能|Rule|規則|Examples|Scenarios|例子)\s*:') { $pendingTags = ''; if ($line -notmatch '^\s*(Examples|Scenarios|例子)') { $cur = $null; $inBg = $false }; continue }
        if ($line -match $StepRe) {
            if ($inBg) { $bg.Add((Norm $line)) } elseif ($null -ne $cur) { $cur.Add((Norm $line)) }
        }
    }
    return [pscustomobject]@{ background = @($bg); scenarios = $sc; skipped = $skipped; manual = $manual }
}

# spec.md → 每一個 Gherkin 區塊 { n = 第幾次迭代（沒有 `## 迭代` 的部分算第 1 次）; start; end（結尾那行 ``` 之後）; text }。
# 一個區塊一筆、不併起來：同一次迭代的區塊可以是不同的驗收層，各自落成一份 .feature。
# 位置以 CRLF 換成 LF 之後的文字為準，跟 Get-IterText、Get-BlockField 用同一份。layer／ui／g 由主迴圈填。
function Get-SpecBlockList([string]$text) {
    $text = $text -replace "`r`n", "`n"
    $iters = @([regex]::Matches($text, '(?m)^##\s*迭代\s*(\d+)') | ForEach-Object { [pscustomobject]@{ pos = $_.Index; n = [int]$_.Groups[1].Value } })
    $list = @()
    foreach ($b in [regex]::Matches($text, '(?ms)^```gherkin[^\n]*\n(.*?)^```')) {
        $n = 1
        foreach ($it in $iters) { if ($it.pos -lt $b.Index) { $n = $it.n } }
        $list += [pscustomobject]@{ n = $n; start = $b.Index; end = $b.Index + $b.Length; text = $b.Groups[1].Value; layer = $null; ui = $null; g = $null }
    }
    return $list
}

function Get-SkippedFromResults([string]$path) {
    [xml]$x = [IO.File]::ReadAllText($path)
    if ($x.TestRun) {   # TRX
        $c = $x.TestRun.ResultSummary.Counters
        $n = 0; foreach ($a in 'notExecuted', 'inconclusive') { if ($c.$a) { $n += [int]$c.$a } }
        return $n
    }
    $n = 0
    foreach ($s in @($x.SelectNodes('//testsuite'))) { if ($s.skipped) { $n += [int]$s.skipped } elseif ($s.disabled) { $n += [int]$s.disabled } }
    if (-not @($x.SelectNodes('//testsuite')).Count) { $n = @($x.SelectNodes('//skipped')).Count }
    return $n
}

# 結果檔 → 每個 test case 的 { names = @(可拿來對應標題的名字); outcome = passed／failed／skipped }
function Get-TestRecords([string]$path) {
    [xml]$x = [IO.File]::ReadAllText($path)
    $recs = @()
    if ($x.TestRun) {   # TRX
        $defs = @{}
        foreach ($d in @($x.TestRun.TestDefinitions.UnitTest)) { if ($d) { $defs[[string]$d.id] = $d } }
        foreach ($u in @($x.TestRun.Results.UnitTestResult)) {
            if (-not $u) { continue }
            $names = @([string]$u.testName)
            $d = $defs[[string]$u.testId]
            if ($d) { $names += [string]$d.name; if ($d.TestMethod) { $names += [string]$d.TestMethod.name }; if ($d.Description) { $names += [string]$d.Description } }
            $o = switch -Regex ([string]$u.outcome) { '^Passed$' { 'passed' } '^(Failed|Error|Timeout|Aborted)$' { 'failed' } default { 'skipped' } }
            $recs += [pscustomobject]@{ names = @($names | Where-Object { $_ }); outcome = $o; project = $null; root = 'trx' }
        }
        return $recs
    }
    $root = [string]$x.DocumentElement.GetAttribute('name')
    foreach ($t in @($x.SelectNodes('//testcase'))) {
        $o = if ($t.SelectSingleNode('failure|error')) { 'failed' } elseif ($t.SelectSingleNode('skipped')) { 'skipped' } else { 'passed' }
        # project：Playwright 的 testsuite hostname 是 project 名稱（其他 runner 是機器名稱）；root：Vitest 的是 vitest tests
        $suite = $t.ParentNode
        $proj = if ($suite -and $suite.LocalName -eq 'testsuite') { [string]$suite.GetAttribute('hostname') } else { '' }
        $recs += [pscustomobject]@{ names = @([string]$t.GetAttribute('name')); outcome = $o; project = $proj; root = $root }
    }
    return $recs
}

# 驗收層／驗收方式那一行：先找這次迭代那一段，沒有再往前找（第 2 次迭代沒重寫就沿用前面的）
function Get-IterText([string]$text, [int]$n) {
    $text = $text -replace "`r`n", "`n"
    $heads = @([regex]::Matches($text, '(?m)^##\s*迭代\s*(\d+)'))
    $h = @($heads | Where-Object { [int]$_.Groups[1].Value -eq $n }) | Select-Object -First 1
    $start = 0; $end = $text.Length
    if ($h) {
        $start = $h.Index
        $next = @($heads | Where-Object { $_.Index -gt $h.Index }) | Select-Object -First 1
        if ($next) { $end = $next.Index }
    } elseif ($heads.Count) { $end = $heads[0].Index }   # 第 1 次：第一個「## 迭代」之前那段
    return @{ region = $text.Substring($start, $end - $start); upto = $text.Substring(0, $end); start = $start; end = $end }
}

function Get-SpecField($iterText, [string]$label) {
    $re = "(?m)^[ \t]*(?:[-*][ \t]+)?\**$label\**[ \t]*[：:][ \t]*(.+?)[ \t]*$"
    foreach ($t in $iterText.region, $iterText.upto) {
        $m = @([regex]::Matches($t, $re))
        if ($m.Count) { return ($m[-1].Groups[1].Value -replace '^\*+|\*+$', '').Trim() }
    }
    return $null
}

# 同一次迭代有好幾個區塊時，第 $i 個區塊的驗收層／驗收方式：先看自己底下（區塊結尾到下一個區塊開頭，最後一個到這次迭代
# 結束）最靠近的那一行；沒寫 → 這次迭代第一個區塊之前那段 → 前幾次迭代（最後寫的那一行）。**不取整段的最後一行**
# （Get-SpecField 的做法）—— 那會讓每個區塊都拿到最後一個區塊的層。
function Get-BlockField([string]$text, $iterText, $iterBlocks, [int]$i, [string]$label) {
    $re = "(?m)^[ \t]*(?:[-*][ \t]+)?\**$label\**[ \t]*[：:][ \t]*(.+?)[ \t]*$"
    $b = $iterBlocks[$i]
    $ownEnd = if ($i + 1 -lt $iterBlocks.Count) { $iterBlocks[$i + 1].start } else { $iterText.end }
    $tries = @(
        @{ t = $text.Substring($b.end, [Math]::Max(0, $ownEnd - $b.end)); nearest = $true }
        @{ t = $text.Substring($iterText.start, [Math]::Max(0, $iterBlocks[0].start - $iterText.start)); nearest = $false }
        @{ t = $text.Substring(0, $iterText.start); nearest = $false }
    )
    foreach ($try in $tries) {
        $m = @([regex]::Matches($try.t, $re))
        if (-not $m.Count) { continue }
        $hit = if ($try.nearest) { $m[0] } else { $m[-1] }
        return ($hit.Groups[1].Value -replace '^\*+|\*+$', '').Trim()
    }
    return $null
}

$UiLayerRe  = '(?i)(^|[^a-z])UI([^a-z]|$)|元件|瀏覽器|browser|component|e2e'
$MethodHint = '驗收方式：{工具}｜{瀏覽器／project}｜{尺寸或輸入方式}｜後端：{真實／替身（依據）}'

# 「驗收方式」那一行 → { layer; browser; tool; kind（playwright／vitest／jest／other）; projects; problems }
function Read-UiMethod([string]$layer, [string]$method) {
    $o = [ordered]@{ layer = $layer; browser = [bool]($layer -match '(?i)瀏覽器|browser|e2e'); raw = $method; tool = $null; kind = $null; projects = @(); problems = @() }
    if (-not $method) { $o.problems += "驗收層是 UI，卻沒有「驗收方式」那一行 —— ③ 要跟使用者確認用什麼驗：$MethodHint"; return [pscustomobject]$o }
    $f = @($method -split '\s*[｜|]\s*')
    if ($f.Count -lt 4 -or @($f[0..3] | Where-Object { -not $_.Trim() }).Count) {
        $o.problems += "「驗收方式」要有四欄、用 ｜ 分隔（不適用的寫 —）：$MethodHint"; return [pscustomobject]$o
    }
    $o.tool = $f[0].Trim()
    $o.kind = switch -Regex ($o.tool) { '(?i)playwright' { 'playwright'; break } '(?i)vitest|quickpickle' { 'vitest'; break } '(?i)jest' { 'jest'; break } default { 'other' } }
    $o.projects = @($f[1] -split '\s*[,，、]\s*' | ForEach-Object { $_.Trim() } | Where-Object { $_ -and $_ -notmatch '^[—–-]+$' })
    if ($o.browser -and $o.kind -in 'vitest', 'jest') { $o.problems += "驗收層是瀏覽器，「驗收方式」卻寫了元件測試工具（$($o.tool)）—— 元件測試不能取代瀏覽器層；要改層就回 ③ 跟使用者確認" }
    if ($o.kind -eq 'playwright' -and -not $o.projects.Count) { $o.problems += '「驗收方式」寫了 Playwright，第二欄卻沒寫跑哪幾個 project（playwright.config 的 projects[].name）' }
    if (($f[3..($f.Count - 1)] -join ' ') -notmatch '(?i)真實|真的|替身|mock|stub|fake|real') { $o.problems += '「驗收方式」第四欄要寫後端接真實的還是替身（替身寫依據，例：後端：替身（依 openapi.yaml））' }
    return [pscustomobject]$o
}

function NormId([string]$s) { return ($s -replace '[^\p{L}\p{N}]', '').ToLowerInvariant() }

# test 名稱的各種寫法 → 正規化後的候選：全名、去掉參數、去掉 namespace／class（xUnit 的 Namespace.Class.Method）
#
# JS 的 runner 把 feature（describe）接在 scenario 前面，以開頭比對永遠對不上。2026-10 實測各家 JUnit 的 testcase name：
#   cucumber-js           取消已付款的訂單／依金額退款 - #1.1              （原本就對得上）
#   playwright-bdd        訂單取消 › 取消已付款的訂單／訂單取消 › 依金額退款 › Example #1
#   quickpickle           Feature: 訂單取消 > Scenario: 取消已付款的訂單
#   @amiceli/vitest-cucumber  Feature: 訂單取消 > Scenario: 取消已付款的訂單 > Given 一筆已付款的訂單（每個 step 一筆）
#   jest-cucumber         訂單取消 取消已付款的訂單                          （空白接起來，只能靠 feature 標題切）
# 所以再加：照 › ／ > 切段、去掉每段開頭的 Gherkin 關鍵字，從第二段起的每個尾巴；以及去掉 feature 標題之後剩下的那段。
function Get-NameKeys($rec, [string]$featureKey = '') {
    $keys = @()
    foreach ($n in $rec.names) {
        $bare = ($n -replace '\(.*$', '').Trim()
        $keys += (NormId $n), (NormId $bare), (NormId ($bare -replace '^.*\.', ''))
        $segs = @($n -split '\s+[›>]\s+' | ForEach-Object { $_ -replace '^\s*(Feature|Rule|Scenario Outline|Scenario Template|Scenario|Example|功能|規則|場景大綱|劇本大綱|場景|劇本|例子)\s*:\s*', '' })
        for ($i = 1; $i -lt $segs.Count; $i++) { $keys += NormId ($segs[$i..($segs.Count - 1)] -join ' ') }
        if ($featureKey) {
            foreach ($k in @((NormId $n), (NormId ($segs -join ' ')))) {
                if ($k.Length -gt $featureKey.Length -and $k.StartsWith($featureKey)) { $keys += $k.Substring($featureKey.Length) }
            }
        }
    }
    return @($keys | Where-Object { $_ } | Select-Object -Unique)
}

# 在 git 工作區裡、比結果檔新的檔。這套流程不 commit，這次的改動全部在工作區裡。
# 工作區底下每個 repo 都看（lib/workspace-repos.ps1）：前後端分成兩個 repo 時，只問根目錄的話後端的改動一個都看不到。
# $resultFulls：拿來比時間的那幾份（對到這份 .feature 的）；$skipFulls：全部的結果檔（它們自己不算改過的檔）。
function Get-NewerSources($repos, [string]$featureFull, [string[]]$resultFulls, [string[]]$skipFulls, [string]$docsRoot) {
    $oldest = ($resultFulls | ForEach-Object { (Get-Item -LiteralPath $_).LastWriteTimeUtc } | Measure-Object -Minimum).Minimum
    $limit = $oldest.AddSeconds(2)
    $cands = @($featureFull)
    foreach ($repo in @($repos)) {
        # diff --name-only 的輸出相對 repo 頂層、ls-files 的相對 -C 那一層 —— 兩個都在頂層跑，才接得回完整路徑。
        $top = @((Invoke-GitUtf8 $repo.dir @('rev-parse', '--show-toplevel')).lines) | Select-Object -First 1
        if (-not $top) { continue }
        $cands += @((Invoke-GitUtf8 $top @('diff', '--name-only', 'HEAD')).lines) + @((Invoke-GitUtf8 $top @('ls-files', '--others', '--exclude-standard')).lines) |
            ForEach-Object { Join-Path $top $_ }
    }
    $skip = @($skipFulls | ForEach-Object { $_ -replace '\\', '/' })
    $docs = ($docsRoot -replace '\\', '/').Trim('/')
    $newer = @()
    foreach ($c in ($cands | Select-Object -Unique)) {
        $p = $c -replace '\\', '/'
        if ($p -in $skip -or -not (Test-Path -LiteralPath $c -PathType Leaf)) { continue }
        $rel = [IO.Path]::GetRelativePath((Get-Location).Path, $c) -replace '\\', '/'
        if ($rel -like "$docs/*" -or $rel -match '(^|/)(bin|obj|target|build|out|dist|TestResults|coverage|node_modules|test-results|playwright-report|\.features-gen|\.next|\.nuxt|\.svelte-kit)/' -or $rel -match '\.(trx|log)$') { continue }
        if ((Get-Item -LiteralPath $c).LastWriteTimeUtc -gt $limit) { $newer += $rel }
    }
    return $newer
}

$results = @()
$exitCode = 0
$coverage = [ordered]@{}   # spec|迭代 → 哪幾個區塊有 .feature 對到（-AllFeatures 用）
foreach ($f in $Feature) {
    $r = [ordered]@{ feature = ($f -replace '\\', '/'); spec = $null; feature_id = $null; iteration = $null; blocks = $null; passed = $true; missing_steps = @(); missing_scenarios = @(); removed_scenarios = @(); removed_steps = @(); skipped_scenarios = @(); manual_scenarios = @(); skipped_tests = $null; scenarios_without_test = $null; scenarios_not_passed = $null; prior_scenarios_without_test = $null; prior_scenarios_not_passed = $null; stale_results_newer = $null; stale_reference = $null; spec_problems = @(); ui_method = $null; ui_method_problems = @(); ui_projects_missing = $null; ui_method_mismatch = $null; error = $null }
    try {
        if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { throw "找不到 $f" }
        $featText = [IO.File]::ReadAllText((Resolve-Path -LiteralPath $f).Path)
        $id = [regex]::Match($featText, '(?m)^\s*#\s*feature-id:\s*([A-Za-z0-9._-]+)')
        if ($id.Success) { $r.feature_id = $id.Groups[1].Value }
        $specPath = if ($Spec) { $Spec } elseif ($r.feature_id) { Join-Path $DocsRoot "$($r.feature_id)/spec.md" } else { $null }
        if (-not $specPath) { throw '.feature 沒有 `# feature-id:` 那一行，也沒有給 -Spec —— ③ 規定 Gherkin 區塊第一行固定寫它' }
        if (-not (Test-Path -LiteralPath $specPath -PathType Leaf)) { throw "找不到 $specPath" }
        $r.spec = ($specPath -replace '\\', '/')
        $specFull = (Resolve-Path -LiteralPath $specPath).Path
        $specText = [IO.File]::ReadAllText($specFull) -replace "`r`n", "`n"
        $allBlocks = @(Get-SpecBlockList $specText)
        if (-not $allBlocks.Count) { throw "$specPath 裡沒有 ``````gherkin 區塊" }
        $iter = if ($Iteration -gt 0) { $Iteration } else { [int](($allBlocks | ForEach-Object { $_.n } | Measure-Object -Maximum).Maximum) }
        $iterBlocks = @($allBlocks | Where-Object { $_.n -eq $iter })
        if (-not $iterBlocks.Count) { throw "$specPath 沒有第 $iter 次迭代的 Gherkin 區塊" }
        $r.iteration = $iter
        $multi = $iterBlocks.Count -gt 1

        $have = Read-Gherkin $featText
        $r.manual_scenarios = @($have.manual)   # delivery-check 拿它核對「待人工驗證」有沒有寫進交付

        # 每個區塊的情境與驗收層；驗收層是 UI 的再解析驗收方式（第 6 項 spec 這一半；結果檔那一半在第 4 項裡一起對）。
        # 只有一個區塊時照舊：這次迭代裡的那一行，沒寫就沿用前幾次的。好幾個區塊時各讀自己底下的（Get-BlockField）。
        $iterText = Get-IterText $specText $iter
        for ($i = 0; $i -lt $iterBlocks.Count; $i++) {
            $b = $iterBlocks[$i]
            $b.g = Read-Gherkin $b.text
            $b.layer = if ($multi) { Get-BlockField $specText $iterText $iterBlocks $i '驗收層' } else { Get-SpecField $iterText '驗收層' }
            if ($b.layer -and $b.layer -match $UiLayerRe) {
                $b.ui = Read-UiMethod $b.layer $(if ($multi) { Get-BlockField $specText $iterText $iterBlocks $i '驗收方式' } else { Get-SpecField $iterText '驗收方式' })
            }
        }

        # 情境標題跨區塊重複：對不回是哪個區塊，結果檔裡的測試也分不出是哪一層的 —— spec 的問題，回 ③
        $owner = @{}; $dups = [ordered]@{}
        for ($i = 0; $i -lt $iterBlocks.Count; $i++) {
            foreach ($t in $iterBlocks[$i].g.scenarios.Keys) {
                if (-not $owner.ContainsKey($t)) { $owner[$t] = $i; continue }
                if ($owner[$t] -eq $i) { continue }
                if (-not $dups.Contains($t)) { $dups[$t] = @($owner[$t] + 1) }
                $dups[$t] = @($dups[$t]) + ($i + 1)
            }
        }
        foreach ($t in $dups.Keys) {
            $r.spec_problems += "同一個情境標題出現在第 $(@($dups[$t] | Select-Object -Unique) -join '、') 個 Gherkin 區塊：$t —— 對不回是哪一層的區塊，結果檔也分不出是哪一層的測試；回 ③ 讓標題分得出層別（例：「$t（API）」「$t（畫面）」）"
        }

        # 這份 .feature 對到哪幾個區塊：含有那個區塊的情境標題（跨區塊重複的不算）。一個都沒對到 → 照舊當成這次的 .feature，
        # 全部的區塊都要比（沒落地就是紅）；-AllFeatures 時當成前幾次迭代的，第 1 項不比 —— 這次的情境有沒有落地，
        # 由迴圈之後的「每個區塊都有一份 .feature 涵蓋」把關。
        $matched = @(for ($i = 0; $i -lt $iterBlocks.Count; $i++) {
            if (@($iterBlocks[$i].g.scenarios.Keys | Where-Object { -not $dups.Contains($_) -and $have.scenarios.Contains($_) }).Count) { $i }
        })
        $wantIdx = @(if ($matched.Count) { $matched } elseif (-not $AllFeatures) { 0..($iterBlocks.Count - 1) })
        if ($multi -or -not $wantIdx.Count) { $r.blocks = @($wantIdx | ForEach-Object { $_ + 1 }) }
        $covKey = "$specFull|$iter"
        if (-not $coverage.Contains($covKey)) { $coverage[$covKey] = [pscustomobject]@{ spec = $r.spec; iteration = $iter; blocks = $iterBlocks; covered = [Collections.Generic.HashSet[int]]::new() } }
        foreach ($i in $matched) { [void]$coverage[$covKey].covered.Add($i) }

        $want = Read-Gherkin ((@($wantIdx | ForEach-Object { $iterBlocks[$_].text })) -join "`n")
        $iterTitles = @{}
        foreach ($b in $iterBlocks) { foreach ($t in $b.g.scenarios.Keys) { $iterTitles[$t] = $true } }

        $uiOf = @{}   # 這次要比的情境 → 它那個區塊的驗收方式（結果檔對得出工具的 Playwright／Vitest 才放進來）
        foreach ($bi in $wantIdx) {
            $b = $iterBlocks[$bi]
            if (-not $b.ui) { continue }
            if (-not $r.ui_method) { $r.ui_method = $b.ui }
            foreach ($p in $b.ui.problems) { $r.ui_method_problems += $(if ($multi) { "第 $($bi + 1) 個區塊：$p" } else { $p }) }
            if (-not $b.ui.problems.Count -and $b.ui.kind -in 'playwright', 'vitest') { foreach ($t in $b.g.scenarios.Keys) { $uiOf[$t] = $b.ui } }
        }

        # 1. 逐字
        foreach ($title in $want.scenarios.Keys) {
            if (-not $have.scenarios.Contains($title)) { $r.missing_scenarios += $title; continue }
            $pool = @($have.scenarios[$title]) + @($have.background)
            foreach ($step in $want.scenarios[$title]) {
                if ($step -notin $pool) { $r.missing_steps += [pscustomobject]@{ scenario = $title; step = $step } }
            }
        }
        foreach ($step in $want.background) {
            if ($step -notin $have.background -and -not @($have.scenarios.Values | Where-Object { $step -in $_ }).Count) {
                $r.missing_steps += [pscustomobject]@{ scenario = '(Background)'; step = $step }
            }
        }

        # 2. 既有的不動（跟 git HEAD 比；這次迭代明講要改的同名 scenario 除外）
        $rel = $null
        # 在 .feature 所在的目錄問 git，不是在工作目錄：前後端分成兩個 repo、工作流裝在外層時，工作目錄不是那個 repo
        # （不是 repo 的話這一項整個跳過；是外層 repo 的話 HEAD 裡根本沒有巢狀 repo 的檔）—— 兩種都不報錯。
        $full = (Resolve-Path -LiteralPath $f).Path -replace '\\', '/'
        $repoTop = (& git -C (Split-Path -Parent $full) rev-parse --show-toplevel 2>$null)
        if ($LASTEXITCODE -eq 0 -and $repoTop) {
            $top = ($repoTop -replace '\\', '/').TrimEnd('/')
            if ($full.StartsWith("$top/", [StringComparison]::OrdinalIgnoreCase)) { $rel = $full.Substring($top.Length + 1) }
        }
        if ($rel) {
            # git 寫出來的是 UTF-8，PowerShell 卻拿 console 的 code page 解碼（zh-TW 是 cp950）—— 中文的 scenario 標題
            # 與 step 解出來是亂碼，跟現在的檔永遠對不上：每一條既有 scenario 都像被刪掉了。解碼期間換成 UTF-8。
            $prevEnc = $null
            try { $prevEnc = [Console]::OutputEncoding; [Console]::OutputEncoding = $Utf8NoBom } catch { }
            try { $old = & git -C $repoTop show "HEAD:$rel" 2>$null }
            finally { if ($prevEnc) { try { [Console]::OutputEncoding = $prevEnc } catch { } } }
            if ($LASTEXITCODE -eq 0 -and $old) {
                $before = Read-Gherkin (($old -join "`n"))
                foreach ($title in $before.scenarios.Keys) {
                    if ($iterTitles.ContainsKey($title)) { continue }       # 這次迭代明講要改的那一條（哪個區塊的都算）
                    if (-not $have.scenarios.Contains($title)) { $r.removed_scenarios += $title; continue }
                    foreach ($step in $before.scenarios[$title]) {
                        if ($step -notin @($have.scenarios[$title]) -and $step -notin $have.background) {
                            $r.removed_steps += [pscustomobject]@{ scenario = $title; step = $step }
                        }
                    }
                }
            }
        }

        # 3. 不略過
        $r.skipped_scenarios = @($have.skipped)
        if ($TestResults.Count) {
            $n = 0; foreach ($t in $TestResults) { $n += (Get-SkippedFromResults $t) }
            $r.skipped_tests = $n

            # 4. 逐條通過。以標題開頭的對應會讓「取消訂單」也吃到「取消訂單失敗」的測試 —— 也對得上更長標題的那個 test 不算。
            $featKey = NormId ([regex]::Match($featText, '(?m)^\s*(?:Feature|功能)\s*:\s*(.+?)\s*$').Groups[1].Value)
            # file：這筆出自哪一份結果檔 —— 第 5 項只拿對到這份 .feature 的那幾份比時間
            $recs = @(foreach ($tr in $TestResults) {
                $trFull = (Resolve-Path -LiteralPath $tr).Path
                foreach ($rec in @(Get-TestRecords $tr)) { [pscustomobject]@{ keys = (Get-NameKeys $rec $featKey); outcome = $rec.outcome; project = $rec.project; root = $rec.root; file = $trFull } }
            })
            # 「較長的標題」要看整份 .feature：這次的「取消訂單」不能吃前幾次「取消訂單並退款」的測試。
            $titles = @(@($want.scenarios.Keys) + @($have.scenarios.Keys) | Select-Object -Unique |
                        ForEach-Object { [pscustomobject]@{ title = $_; key = (NormId $_); prior = (-not $want.scenarios.Contains($_)) } })
            $r.scenarios_without_test = @(); $r.scenarios_not_passed = @()
            $r.prior_scenarios_without_test = @(); $r.prior_scenarios_not_passed = @()
            if ($uiOf.Count) { $r.ui_projects_missing = @(); $r.ui_method_mismatch = @() }
            $usedResults = [Collections.Generic.HashSet[string]]::new()
            foreach ($t in $titles) {
                $longer = @($titles | Where-Object { $_.key.Length -gt $t.key.Length -and $_.key.StartsWith($t.key) } | ForEach-Object { $_.key })
                $hit = @($recs | Where-Object {
                    $ks = $_.keys
                    @($ks | Where-Object { $_.StartsWith($t.key) }).Count -and -not @($ks | Where-Object { $k = $_; @($longer | Where-Object { $k.StartsWith($_) }).Count }).Count
                })
                if (-not $hit.Count) {
                    # @manual 不分這次或前幾次都不要求測試（implementer 會把這次標的回報成「待人工驗證」，delivery-check 核對它寫進了交付）
                    if ($t.title -in $have.manual) { continue }
                    if (-not $t.prior) { $r.scenarios_without_test += $t.title }
                    elseif ($t.title -notin $have.skipped) { $r.prior_scenarios_without_test += $t.title }
                    continue
                }
                foreach ($h in $hit) { [void]$usedResults.Add($h.file) }
                # 6. 驗收方式：這次迭代的 scenario 要用**它那個區塊**宣告的工具、在宣告的每一個 project 通過
                $tu = if ($t.prior) { $null } else { $uiOf[$t.title] }
                if ($tu) {
                    if ($tu.kind -eq 'playwright') {
                        $ok = @($hit | Where-Object { $_.outcome -eq 'passed' })
                        $miss = @($tu.projects | Where-Object { $p = $_; -not @($ok | Where-Object { $_.project -ceq $p }).Count })
                        if ($miss.Count) { $r.ui_projects_missing += [pscustomobject]@{ scenario = $t.title; detail = ($miss -join '、') } }
                    } elseif (-not @($hit | Where-Object { $_.root -match '(?i)vitest' }).Count) {
                        $r.ui_method_mismatch += [pscustomobject]@{ scenario = $t.title; detail = $tu.tool }
                    }
                }
                $bad = @($hit | Where-Object { $_.outcome -ne 'passed' } | ForEach-Object { $_.outcome })

                if ($bad.Count) {
                    $entry = [pscustomobject]@{ scenario = $t.title; outcomes = $bad }
                    if ($t.prior) { $r.prior_scenarios_not_passed += $entry } else { $r.scenarios_not_passed += $entry }
                }
            }

            # 5. 不過期
            if ($null -eq $WsRepos) { $WsRepos = @(Get-WorkspaceRepos (Get-Location).Path) }
            # 拿對到這份 .feature 的結果檔比時間；一筆都沒對到（全部沒有測試，上面已經紅）才拿全部的
            $allResults = @($TestResults | ForEach-Object { (Resolve-Path -LiteralPath $_).Path })
            $refResults = @(if ($usedResults.Count) { $usedResults } else { $allResults })
            $r.stale_results_newer = @(Get-NewerSources $WsRepos (Resolve-Path -LiteralPath $f).Path $refResults $allResults $DocsRoot)
            if (@($r.stale_results_newer | Where-Object { $_ }).Count) {
                $oldestRef = $refResults | Sort-Object { (Get-Item -LiteralPath $_).LastWriteTimeUtc } | Select-Object -First 1
                $r.stale_reference = [IO.Path]::GetRelativePath((Get-Location).Path, $oldestRef) -replace '\\', '/'
            }
        }

        $r.passed = -not ($r.missing_steps.Count -or $r.missing_scenarios.Count -or $r.removed_scenarios.Count -or $r.removed_steps.Count -or
                          $r.skipped_scenarios.Count -or ($r.skipped_tests -gt 0) -or
                          @($r.scenarios_without_test | Where-Object { $_ }).Count -or @($r.scenarios_not_passed | Where-Object { $_ }).Count -or
                          @($r.prior_scenarios_without_test | Where-Object { $_ }).Count -or @($r.prior_scenarios_not_passed | Where-Object { $_ }).Count -or
                          @($r.stale_results_newer | Where-Object { $_ }).Count -or @($r.ui_method_problems | Where-Object { $_ }).Count -or
                          @($r.spec_problems | Where-Object { $_ }).Count -or
                          @($r.ui_projects_missing | Where-Object { $_ }).Count -or @($r.ui_method_mismatch | Where-Object { $_ }).Count)   # 沒給 -TestResults 時是 $null，而 @($null).Count 是 1
        if (-not $r.passed -and $exitCode -eq 0) { $exitCode = 2 }
    } catch {
        $r.passed = $false; $r.error = $_.Exception.Message; $exitCode = 1
    }
    $results += [pscustomobject]$r
}

# -AllFeatures：每個區塊都要有一份 .feature 涵蓋。逐份比只看得到「給了的那幾份對不對」—— 少落一層的 .feature 比不出來。
$uncovered = @()
if ($AllFeatures) {
    foreach ($c in $coverage.Values) {
        for ($i = 0; $i -lt $c.blocks.Count; $i++) {
            if ($c.covered.Contains($i)) { continue }
            $uncovered += [pscustomobject]@{ spec = $c.spec; iteration = $c.iteration; block = $i + 1; layer = $c.blocks[$i].layer; scenarios = @($c.blocks[$i].g.scenarios.Keys) }
        }
    }
    if ($uncovered.Count -and $exitCode -eq 0) { $exitCode = 2 }
}

# 「迭代 N」；好幾個區塊時加上比的是第幾個，一個都沒對到（-AllFeatures 的前幾次迭代那幾份）講明不含這次的情境
function Format-Where($r) {
    $w = "迭代 $($r.iteration)"
    if ($null -eq $r.blocks) { return $w }
    if (@($r.blocks).Count) { return "$w，第 $(@($r.blocks) -join '、') 個 Gherkin 區塊" }
    return "$w，不含這次的情境"
}

if ($Json) {
    [pscustomobject]@{ passed = ($exitCode -eq 0); results = $results; uncovered_blocks = $uncovered } | ConvertTo-Json -Depth 6 -Compress
} else {
    foreach ($r in $results) {
        if ($r.error) { [Console]::Error.WriteLine("[gherkin-check] $($r.feature)：$($r.error)"); continue }
        if ($r.passed) {
            $extra = if ($null -ne $r.scenarios_without_test) { '、每條 scenario（含前幾次迭代的）都有通過的測試、結果檔不過期' } else { '' }
            if ($null -ne $r.ui_projects_missing) {
                $extra += if ($r.ui_method.kind -eq 'playwright') { "、在宣告的每個 project（$($r.ui_method.projects -join '、')）都通過" } else { "、是 $($r.ui_method.tool) 跑出來的" }
            } elseif ($r.ui_method -and $r.ui_method.kind -notin 'playwright', 'vitest') {
                $extra += "（驗收方式 $($r.ui_method.tool) 從結果檔看不出工具，交給 reviewer 對）"
            }
            "[gherkin-check] OK — $($r.feature) 對 $($r.spec)（$(Format-Where $r)）逐字一致、既有的沒動、沒有略過$extra。"; continue
        }
        [Console]::Error.WriteLine("[gherkin-check] $($r.feature) 對 $($r.spec)（$(Format-Where $r)）：")
        foreach ($s in @($r.spec_problems)) { if ($s) { [Console]::Error.WriteLine("  - spec 的問題：$s") } }
        foreach ($s in $r.missing_scenarios) { [Console]::Error.WriteLine("  - spec 的 scenario 不在 .feature 裡（或標題被改了）：$s") }
        foreach ($s in $r.missing_steps)     { [Console]::Error.WriteLine("  - 步驟沒有逐字照抄（$($s.scenario)）：$($s.step)") }
        foreach ($s in $r.removed_scenarios) { [Console]::Error.WriteLine("  - 既有的 scenario 被刪了：$s —— QA 的工作區，刪掉不會有任何測試變紅") }
        foreach ($s in $r.removed_steps)     { [Console]::Error.WriteLine("  - 既有 step 的措辭被改了（$($s.scenario)）：$($s.step) —— 會讓 QA 的自動化靜默斷掉；真要改，寫進「風險與待確認」交給 orchestrator 問使用者") }
        foreach ($s in $r.skipped_scenarios) { [Console]::Error.WriteLine("  - scenario 被標成略過：$s —— skipped 不是綠燈") }
        if ($r.skipped_tests -gt 0)          { [Console]::Error.WriteLine("  - 測試結果裡有 $($r.skipped_tests) 個 skipped —— skipped 不是綠燈") }
        foreach ($s in @($r.scenarios_without_test)) { if ($s) { [Console]::Error.WriteLine("  - 結果檔裡找不到這條 scenario 的測試：$s —— step 沒繫結、.feature 沒編進測試專案，或給錯了結果檔（標題與 test 名稱只比字母和數字）") } }
        foreach ($s in @($r.scenarios_not_passed))   { if ($s) { [Console]::Error.WriteLine("  - 這條 scenario 的測試沒有全部通過（$($s.outcomes -join '、')）：$($s.scenario)") } }
        foreach ($s in @($r.prior_scenarios_without_test)) { if ($s) { [Console]::Error.WriteLine("  - 前幾次迭代的 scenario 在結果檔裡找不到測試：$s —— 這次的改動讓它的 step 失去繫結，或給的結果檔只跑了部分測試（要給全套的）；QA 手動測的請標 @manual") } }
        foreach ($s in @($r.prior_scenarios_not_passed))   { if ($s) { [Console]::Error.WriteLine("  - 前幾次迭代的 scenario 測試沒有全部通過（$($s.outcomes -join '、')）：$($s.scenario) —— 這次的改動弄壞了已經交付的行為") } }
        foreach ($s in @($r.ui_method_problems)) { if ($s) { [Console]::Error.WriteLine("  - $s") } }
        foreach ($s in @($r.ui_projects_missing)) { if ($s) { [Console]::Error.WriteLine("  - 這條 scenario 沒有在「驗收方式」宣告的 project 通過：$($s.scenario)（缺 $($s.detail)）—— 要給 Playwright 的 JUnit（testsuite hostname 就是 project 名稱），而且每個宣告的 project 都要跑") } }
        foreach ($s in @($r.ui_method_mismatch))  { if ($s) { [Console]::Error.WriteLine("  - 這條 scenario 的測試不是「驗收方式」宣告的工具（$($s.detail)）跑出來的：$($s.scenario) —— 給那個工具的 JUnit，或回 ③ 改驗收方式") } }
        if (@($r.stale_results_newer | Where-Object { $_ }).Count) { [Console]::Error.WriteLine("  - 結果檔比這些改過的檔舊，不是現在這份程式碼的結果，重跑測試再檢查$(if ($r.stale_reference) { "（要重跑的是 $($r.stale_reference) 那一套）" })：$((@($r.stale_results_newer) | Select-Object -First 5) -join '、')") }
    }
    foreach ($u in $uncovered) {
        [Console]::Error.WriteLine("[gherkin-check] $($u.spec)（迭代 $($u.iteration)）第 $($u.block) 個 Gherkin 區塊（驗收層：$(if ($u.layer) { $u.layer } else { '沒寫' })）沒有任何一份 .feature 涵蓋：$(@($u.scenarios) -join '、') —— 那一層的 .feature 還沒落地，或沒放進 -Feature")
    }
}
exit $exitCode
