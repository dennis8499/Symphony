# delivery-check.ps1
# ⑥ 交付前的總檢查：一次跑完、只回一份精簡收據。orchestrator 寫完 spec.md 的「交付」一節之後跑一次，過了才回報交付。
#
# 為什麼要有它（借自 archify 的 finalize：一個指令串起所有關卡、回一份有界的收據，沒過的每一項附修法）：
# ⑥ 以前全是榮譽制 —— orchestrator 憑記憶把好幾輪子代理的回傳拼成殘留風險，沒有任何東西核對。
# 漏掉的那一項不會讓任何測試變紅，只會讓下一次迭代或修 bug 的人以為那裡驗過了。而它要的資料大多已經在磁碟上：
#   1. 審核：bdd-docs/{id}/review.md 存在，VERDICT 是 PASS；是 FAIL（使用者在修正輪上限接受了這一版）時，
#      每一項還開著的 [必修]／[需決定] 都要寫進交付。審核列的「既有問題」要留進 bdd-docs/known-issues.md（4.32.0）。
#   2. 驗收條件：repo 裡首行 `# feature-id: {id}` 的 .feature 交給 gherkin-check 跑一次（帶 -TestResults 與 -AllFeatures：
#      spec 有好幾個區塊、前後端各落一份 .feature 時，每個區塊都要有一份涵蓋 —— 少落一層的那一份逐份比是比不出來的）。
#      最後一輪修正之後沒重跑測試的話，結果檔會比改過的檔舊 —— 這裡擋得到，implementer 回報當時的綠燈擋不到。
#   3. 交付一節：spec.md 有 `## 交付 —— {日期}`、裡面有「殘留風險」那一行，而且提到下面每一項：
#        - .feature 裡標 @manual 的 scenario（待人工驗證）
#        - 審核快照（reviews/*.md）與 review.md 裡每一項「接受不修」
#        - review.md 是 FAIL 時還開著的每一項 [必修]
#      「提到」是寬鬆的：任何一節「交付」（含前幾次迭代的）提到那條 scenario 的標題（只比字母和數字），
#      或那個檔的路徑／檔名就算。寬的那一側：同一個檔另一個問題也算數，不會假紅。
#   4. 寫檔時那兩道 gate 再跑一次：這個 feature 的 bdd-docs/ 產出跑殘留掃描（dlp-gate），這次改過的檔跑規範的 block 規則
#      （guideline-gate）。hooks 跑不起來的環境（公司政策只允許管理員部署的 hooks）寫檔時沒有人擋，這是最後一道。
#   5. 元件規範（4.33.0）：這次改過的檔碰到的 guidelines/components/*.md，spec.md 的「元件規範」那一行都要列（component-match）。
#   6. 架構（5.0.0）：有 bdd-docs/architecture/c2-containers.md 時，spec.md 的「架構」那一行要在、container 與 ADR 指得到、
#      沒列被取代的 ADR、適用的 ADR 都列了、沒寫著「違反」；這次改過的檔照「程式位置」落到的 container 都要列，
#      列到的 container「程式位置」不能還是「—」；架構檔本身的結構也要過（architecture-check）。
#   7. 規範核對（5.3.0）：有 guidelines/ 時，review.md 的「## 規範核對」要逐條判過每一條適用的 MUST（編號照 guideline-must.ps1；
#      sql／api／frontend 整份不適用可以寫一行）；[建議] 引用的 SHOULD 編號（#S）要寫進交付 —— 第 3 項一起核對。
#      規範只在動手前讀一次、寫到後面就被沖淡，事後被問又認得出那一條：缺的是逐條對照。判得對不對是 reviewer 的事，有沒有每條都判，這裡查。
# 「外部來源只用替身驗過」只在 implementer 的回傳裡、不在磁碟上 —— 這支看不到，通過時提醒一句。
#
# 唯讀：不寫任何檔。DLP：只回 scenario 標題、檔:行與審核的問題摘要（都已經在 bdd-docs/ 或 QA 的 .feature 裡）。
#
# Exit: 0 = 可以交付；2 = 有沒過的項目（訊息附修法）；1 = feature-id 不合法、找不到 spec.md 等錯誤。

[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$FeatureId,
    [string[]]$TestResults = @(),        # implementer 最後一次回報的結果檔（全套測試的 TRX 或 JUnit XML）
    [string]$DocsRoot = 'bdd-docs',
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

. (Join-Path $PSScriptRoot 'lib/workspace-repos.ps1')
. (Join-Path $PSScriptRoot 'lib/source-files.ps1')
. (Join-Path $PSScriptRoot 'lib/guidelines.ps1')
. (Join-Path $PSScriptRoot 'lib/components.ps1')
$GuidelineRoot = 'guidelines'

$MaxItems = 5   # 每一項問題最多列幾筆，其餘只給數量（收據要有界；全文在各自的檔或 gherkin-check 裡）

function Fail-Hard([string]$msg) {
    if ($Json) { [pscustomobject]@{ passed = $false; feature_id = $FeatureId; error = $msg } | ConvertTo-Json -Compress }
    else { [Console]::Error.WriteLine("[delivery-check] $msg") }
    exit 1
}

function NormId([string]$s) { return ($s -replace '[^\p{L}\p{N}]', '').ToLowerInvariant() }

# 解析格式跟 dlp-gate 的 Get-MustItems 同一條（reviewer.toml 規定的那一行）。
function Get-MustItems([string]$text) {
    $out = @()
    foreach ($line in ($text -replace "`r`n", "`n") -split "`n") {
        $m = [regex]::Match($line, '^\s*\d+\.\s*\[(?:必修|需決定)\]\s*(.+?)\s+——\s+(.+?)\s*$')
        if (-not $m.Success) { continue }
        $loc = $m.Groups[1].Value.Trim().Trim('`', '{', '}')
        $out += [pscustomobject]@{ location = $loc; file = ($loc -replace '(:\d+(-\d+)?)+$', ''); problem = $m.Groups[2].Value }
    }
    return $out
}

# 「## 上一輪必修的交代」裡的「接受不修」（格式同 dlp-gate 的 Get-AccountedFiles）。
function Get-AcceptedItems([string]$text) {
    $out = @(); $in = $false
    foreach ($line in ($text -replace "`r`n", "`n") -split "`n") {
        if ($line -match '^##\s') { $in = $line -match '^##\s*上一輪必修的交代'; continue }
        if (-not $in) { continue }
        $m = [regex]::Match($line, '^\s*[-*]\s*(.+?)\s+——\s+(.+?)[:：]\s*接受不修\s*——\s*\S')
        if (-not $m.Success) { continue }
        $loc = $m.Groups[1].Value.Trim().Trim('`', '{', '}')
        $out += [pscustomobject]@{ location = $loc; file = ($loc -replace '(:\d+(-\d+)?)+$', ''); problem = $m.Groups[2].Value.Trim() }
    }
    return $out
}

# 「## 既有問題」一節（reviewer.toml：這次改動之前就在的，不算這次的發現；4.32.0）。
function Get-KnownIssueItems([string]$text) {
    $out = @(); $in = $false
    foreach ($line in ($text -replace "`r`n", "`n") -split "`n") {
        if ($line -match '^##\s') { $in = $line -match '^##\s*既有問題'; continue }
        if (-not $in) { continue }
        $m = [regex]::Match($line, '^\s*[-*]\s*(.+?)\s+——\s+(.+?)\s*$')
        if (-not $m.Success) { continue }
        $loc = $m.Groups[1].Value.Trim().Trim('`', '{', '}')
        $out += [pscustomobject]@{ location = $loc; file = ($loc -replace '(:\d+(-\d+)?)+$', ''); problem = $m.Groups[2].Value.Trim() }
    }
    return $out
}

# 首行 `# feature-id: {id}` 的 .feature（判法跟 gherkin-check 找 spec 的那一條相同：第一個 feature-id 行）。
# 單一 repo 用 git（照 .gitignore 篩）；工作區底下有好幾個 repo、或根目錄不是 repo 時逐檔走 —— 根目錄的 git 看不進
# 巢狀 repo，前後端分成兩個 repo 時 .feature 全在裡面，會一個都找不到（lib/workspace-repos.ps1）。
function Get-FeatureFiles([string]$id) {
    $cands = @()
    $here = (Get-Location).Path
    $listed = if (Test-SingleRepo @(Get-WorkspaceRepos $here)) { Invoke-GitUtf8 $here @('ls-files', '--cached', '--others', '--exclude-standard', '--', '*.feature') } else { $null }
    if ($listed -and $listed.ok) {
        $cands = @($listed.lines)
    } else {
        $cands = @(Select-WorkspaceFiles -Files (Get-WorkspaceFiles -Root $here -ExcludeDirs @('.git', 'node_modules', 'bin', 'obj', 'target', 'build', 'out', 'dist', '.features-gen')) -Patterns '*.feature' |
            ForEach-Object { Get-WorkspaceRelPath $here $_.FullName })
    }
    $docs = ($DocsRoot -replace '\\', '/').Trim('/')
    $hit = @()
    foreach ($c in $cands) {
        $rel = $c -replace '\\', '/'
        if ($rel -like "$docs/*" -or -not (Test-Path -LiteralPath $rel -PathType Leaf)) { continue }
        $m = [regex]::Match([IO.File]::ReadAllText((Resolve-Path -LiteralPath $rel).Path), '(?m)^\s*#\s*feature-id:\s*([A-Za-z0-9._-]+)')
        if ($m.Success -and $m.Groups[1].Value -ceq $id) { $hit += $rel }
    }
    return $hit
}

$problems = [Collections.Generic.List[object]]::new()
function Add-Problem([string]$code, [string]$detail, [string]$fix, [string[]]$items = @()) {
    $items = @($items | Where-Object { $_ })
    $problems.Add([pscustomobject]@{
        code = $code; detail = $detail; fix = $fix
        items = @($items | Select-Object -First $MaxItems); omitted = [Math]::Max(0, $items.Count - $MaxItems)
    })
}

if ($FeatureId -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]*$') { Fail-Hard "feature-id「$FeatureId」不合法 —— 是 bdd-docs/ 底下那個目錄名" }
$specRel = "$(($DocsRoot -replace '\\', '/').TrimEnd('/'))/$FeatureId/spec.md"
if (-not (Test-Path -LiteralPath $specRel -PathType Leaf)) { Fail-Hard "找不到 $specRel" }
$specText = [IO.File]::ReadAllText((Resolve-Path -LiteralPath $specRel).Path) -replace "`r`n", "`n"
$featureDir = Split-Path $specRel -Parent

# ---- 1. 審核 ----
$verdict = $null
$openMust = @()
$reviewText = $null
$deviations = @()   # [建議] 引用的 SHOULD 編號（第 7 項）：這一版沒照做的 SHOULD，要寫進交付
$reviewRel = "$featureDir/review.md" -replace '\\', '/'
if (-not (Test-Path -LiteralPath $reviewRel -PathType Leaf)) {
    Add-Problem 'no-review' "沒有 $reviewRel —— ⑤ 沒跑過" '委派 reviewer（mode: code）審過再交付'
} else {
    $reviewText = [IO.File]::ReadAllText((Resolve-Path -LiteralPath $reviewRel).Path)
    $vm = [regex]::Match($reviewText, '(?m)^\s*VERDICT\s*:\s*(PASS|FAIL)\b')
    if (-not $vm.Success) {
        Add-Problem 'review-no-verdict' "$reviewRel 沒有 VERDICT: PASS | FAIL 那一行" '請 reviewer 照它的格式重寫 review.md'
    } else {
        $verdict = $vm.Groups[1].Value
        if ($verdict -eq 'FAIL') { $openMust = @(Get-MustItems $reviewText) }
    }
    $deviations = @(Get-GuidelineDeviations $reviewText)
}
# 接受不修：每一輪快照加上最新的 review.md（「上一輪必修的交代」只涵蓋上一輪，早幾輪接受的只留在快照裡）。
$accepted = @()
$reviewSources = @(Get-ChildItem -LiteralPath (Join-Path $featureDir 'reviews') -Filter '*.md' -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTimeUtc, Name | ForEach-Object { $_.FullName })
if (Test-Path -LiteralPath $reviewRel -PathType Leaf) { $reviewSources += (Resolve-Path -LiteralPath $reviewRel).Path }
$seen = @{}
foreach ($src in $reviewSources) {
    foreach ($a in @(Get-AcceptedItems ([IO.File]::ReadAllText($src)))) {
        $k = "$($a.file)|$(NormId $a.problem)"
        if (-not $seen.ContainsKey($k)) { $seen[$k] = $true; $accepted += $a }
    }
}
# 既有問題：同樣看每一輪快照 —— 修正輪的 reviewer 只重讀改過的範圍，第一輪列的不會再出現在最後那份。
# 要留進 bdd-docs/known-issues.md（orchestrator 在 ⑥ 寫）；對應只看檔（寬的那一側，跟殘留風險同一個判法）。
$knownRel = "$(($DocsRoot -replace '\\', '/').TrimEnd('/'))/known-issues.md"
$knownText = if (Test-Path -LiteralPath $knownRel -PathType Leaf) { ([IO.File]::ReadAllText((Resolve-Path -LiteralPath $knownRel).Path) -replace '\\', '/').ToLowerInvariant() } else { '' }
$knownIssues = @(); $seenKnown = @{}
foreach ($src in $reviewSources) {
    foreach ($k in @(Get-KnownIssueItems ([IO.File]::ReadAllText($src)))) {
        $key = ($k.file -replace '\\', '/').ToLowerInvariant()
        if ($seenKnown.ContainsKey($key)) { continue }
        $seenKnown[$key] = $true
        $knownIssues += [pscustomobject]@{ text = "$($k.location) —— $($k.problem)"; ok = $knownText.Contains($key) }
    }
}
$knownMissing = @($knownIssues | Where-Object { -not $_.ok })

# ---- 2. 驗收條件（gherkin-check） ----
$features = @(Get-FeatureFiles $FeatureId)
$manual = @()
$gherkin = [ordered]@{ applicable = $false; features = $features; passed = $null }
$specHasGherkin = $specText -match '(?m)^```gherkin'
if (-not $features.Count) {
    if ($specHasGherkin) {
        Add-Problem 'feature-not-found' "spec.md 有 Gherkin 區塊，但 repo 裡找不到首行 # feature-id: $FeatureId 的 .feature" '請 implementer 把 Gherkin 區塊落成 .feature（放在測試樹、首行保留 # feature-id:），或確認它在 git 看得到的位置'
    }
} else {
    $gherkin.applicable = $true
    $missingResults = @($TestResults | Where-Object { -not (Test-Path -LiteralPath $_ -PathType Leaf) })
    if (-not $TestResults.Count) {
        Add-Problem 'no-test-results' '.feature 存在，但沒有給結果檔 —— 判不出每條 scenario 有沒有通過、是不是現在這份程式碼跑的' '帶 implementer 最後一次回報的全套測試結果檔：-TestResults {TRX 或 JUnit XML 的 path}'
    } elseif ($missingResults.Count) {
        Add-Problem 'test-results-missing' '給的結果檔不存在' '確認 path；不在了就請 implementer 重跑全套測試' $missingResults
    }
    $useResults = if ($TestResults.Count -and -not $missingResults.Count) { $TestResults } else { @() }
    # -AllFeatures：這就是這個 feature-id 的全部 .feature —— spec 有好幾個區塊（前後端各一個）時，少落一層的 .feature 才抓得到
    $gcOut = & (Join-Path $PSScriptRoot 'gherkin-check.ps1') -Feature $features -TestResults $useResults -DocsRoot $DocsRoot -AllFeatures -Json
    $gc = $null
    try { $gc = ($gcOut | Out-String) | ConvertFrom-Json } catch { }
    if (-not $gc) {
        Add-Problem 'gherkin-check-error' 'gherkin-check 沒有回結果' "自己跑一次看訊息：pwsh -NoProfile -File .codex/scripts/gherkin-check.ps1 -Feature $($features -join ',')"
    } else {
        $labels = [ordered]@{
            error                        = '跑不起來'
            missing_scenarios            = 'spec 的 scenario 不在 .feature 裡'
            missing_steps                = '步驟沒有逐字照抄'
            removed_scenarios            = '既有的 scenario 被刪了'
            removed_steps                = '既有 step 的措辭被改了'
            skipped_scenarios            = 'scenario 被標成略過'
            scenarios_without_test       = '結果檔裡找不到這條 scenario 的測試'
            scenarios_not_passed         = '這條 scenario 的測試沒有全部通過'
            prior_scenarios_without_test = '前幾次迭代的 scenario 找不到測試'
            prior_scenarios_not_passed   = '前幾次迭代的 scenario 沒有全部通過'
            stale_results_newer          = '結果檔比這些改過的檔舊'
            spec_problems                = 'spec 的問題'
            ui_method_problems           = '驗收方式'
            ui_projects_missing          = '沒有在驗收方式宣告的 project 通過'
            ui_method_mismatch           = '不是驗收方式宣告的工具跑的'
        }
        $items = @()
        foreach ($r in @($gc.results)) {
            $manual += @($r.manual_scenarios | Where-Object { $_ })
            foreach ($k in $labels.Keys) {
                foreach ($v in @($r.$k | Where-Object { $_ })) {
                    $txt = if ($v -is [string]) { $v } elseif ($v.scenario -and $v.step) { "$($v.scenario)：$($v.step)" } elseif ($v.scenario -and $v.detail) { "$($v.scenario)（$($v.detail)）" } elseif ($v.scenario) { $v.scenario } else { [string]$v }
                    $items += "$($labels[$k])：$txt"
                }
            }
            if ($r.skipped_tests -gt 0) { $items += "測試結果裡有 $($r.skipped_tests) 個 skipped" }
            if ($r.stale_reference -and @($r.stale_results_newer | Where-Object { $_ }).Count) { $items += "要重跑的結果檔：$($r.stale_reference)" }
        }
        foreach ($u in @($gc.uncovered_blocks | Where-Object { $_ })) {
            $items += "沒有任何 .feature 涵蓋的區塊：第 $($u.block) 個（驗收層：$(if ($u.layer) { $u.layer } else { '沒寫' })）—— $(@($u.scenarios) -join '、')"
        }
        $items = @($items | Select-Object -Unique)   # 兩份 .feature 指到同一份要重跑的結果檔時只列一次
        $gherkin.passed = [bool]$gc.passed
        if (-not $gc.passed) {
            $cmd = "pwsh -NoProfile -File .codex/scripts/gherkin-check.ps1 -Feature $($features -join ',')$(if ($useResults.Count) { " -TestResults $($useResults -join ',')" }) -AllFeatures"
            Add-Problem 'gherkin' 'gherkin-check 沒過' "驗收方式沒寫或寫不完整、同一個情境標題出現在兩個 Gherkin 區塊 → 回 ③ 改 spec、跟使用者確認；有區塊沒有任何 .feature 涵蓋 → 請 implementer 把那個區塊落成 .feature；結果檔過期 → 請 implementer 重跑全套測試（前後端各一套就兩套都跑）、給新的結果檔；其餘是實作的問題 → 交回 implementer（mode: fix）。全文：$cmd" $items
        }
    }
}
$manual = @($manual | Select-Object -Unique)
$gherkin.manual = $manual

# ---- 3. 交付一節 ----
$sections = @([regex]::Matches($specText, '(?ms)^##[ \t]*交付[^\n]*\n(.*?)(?=^##\s|\z)') | ForEach-Object { $_.Groups[1].Value })
$allDelivery = $sections -join "`n"
$deliveryNorm = NormId $allDelivery
$deliveryLower = $allDelivery.ToLowerInvariant()
function Test-Mentioned([string]$file) {
    if (-not $file) { return $false }
    $f = ($file -replace '\\', '/').ToLowerInvariant()
    $leaf = [IO.Path]::GetFileName($f)
    return $deliveryLower.Contains($f) -or ($leaf -and $deliveryLower.Contains($leaf))
}
$required = @()
foreach ($s in $manual)   { $required += [pscustomobject]@{ kind = 'manual';   text = "待人工驗證：$s"; ok = ([bool]$deliveryNorm -and $deliveryNorm.Contains((NormId $s))) } }
foreach ($a in $accepted) { $required += [pscustomobject]@{ kind = 'accepted'; text = "接受不修：$($a.location) —— $($a.problem)"; ok = (Test-Mentioned $a.file) } }
foreach ($o in $openMust) { $required += [pscustomobject]@{ kind = 'open-must'; text = "未修（審核 FAIL）：$($o.location) —— $($o.problem)"; ok = (Test-Mentioned $o.file) } }
# SHOULD 偏離對編號（寬的那一側：交付任何一處提到那個編號就算）
foreach ($d in $deviations) { $required += [pscustomobject]@{ kind = 'deviation'; text = "規範偏離：$($d.id) —— $($d.text)"; ok = $deliveryLower.Contains($d.id.ToLowerInvariant()) } }
$missing = @($required | Where-Object { -not $_.ok })

if (-not $sections.Count) {
    Add-Problem 'no-delivery-section' 'spec.md 沒有「## 交付 —— {日期}」一節' '在 spec.md 尾端寫「## 交付 —— {日期}」：怎麼驗的（指令、結果）與殘留風險（沒有寫「無」）'
} elseif ($sections[-1] -notmatch '殘留風險|剩餘風險') {
    Add-Problem 'delivery-no-risk-line' '最後那一節「交付」沒有寫殘留風險' '補一行「殘留風險：」，逐項列出；沒有就寫「殘留風險：無」'
}
if ($missing.Count) {
    Add-Problem 'delivery-missing-risk' '這幾項殘留風險沒有寫進「交付」' '一項一行寫進最後那一節「交付」的殘留風險（照下面的寫法；檔:行與 scenario 標題要寫出來，這支靠它們對）' @($missing | ForEach-Object { $_.text })
}
# FAIL 本身不擋：使用者在修正輪上限接受了這一版就能交付，代價是每一項必修都寫進殘留風險（上面已經核對）。
# 但 FAIL 卻一項必修都沒有 → reviewer 寫壞了，那不能當成「接受了」。
if ($verdict -eq 'FAIL' -and -not $openMust.Count) {
    Add-Problem 'review-fail-without-must' 'review.md 是 FAIL，卻解析不到任何 [必修] 或 [需決定]' '請 reviewer 照格式重寫（「N. [必修] 檔:行 —— 問題」），或確認這一版到底能不能交'
}
if ($knownMissing.Count) {
    Add-Problem 'known-issue-missing' "審核列的既有問題沒有留進 $knownRel" "一項一行追加進 ${knownRel}：- {日期} ${FeatureId}：{檔:行} —— {問題}（對話一關，這些就只剩審核快照裡找得到）" @($knownMissing | ForEach-Object { $_.text })
}

# ---- 4. 寫檔時那兩道 gate，交付前再跑一次 ----
# hooks 跑不起來的環境（公司政策只允許管理員部署的 hooks、或沒信任）寫檔時沒有人擋 —— 這裡是最後一道。
# hooks 有在跑時這兩項本來就是綠的，多跑一次只花幾秒。
#   - 殘留掃描（dlp-gate）：這個 feature 的 bdd-docs/ 產出，加上 project-map.md。
#   - 規範（guideline-gate）：工作區裡每個 repo 改過或新增的檔（lib/workspace-repos.ps1）。不掃整個 repo ——
#     既有的違規不是這次造成的，擋下來 orchestrator 也無從處理。不是 git 的專案判不出改過哪些檔，跳過（gates.guideline 說明）。
$gates = [ordered]@{ dlp = $null; guideline = $null; components = $null; architecture = $null }
$here = (Get-Location).Path
$dlpTargets = @(Get-ChildItem -LiteralPath $featureDir -Recurse -File -ErrorAction SilentlyContinue | ForEach-Object { [IO.Path]::GetRelativePath($here, $_.FullName) -replace '\\', '/' })
if (Test-Path -LiteralPath "$DocsRoot/project-map.md" -PathType Leaf) { $dlpTargets += "$($DocsRoot.TrimEnd('/', '\'))/project-map.md" }
if ($knownText) { $dlpTargets += $knownRel }
$archDir = "$(($DocsRoot -replace '\\', '/').TrimEnd('/'))/architecture"
if (Test-Path -LiteralPath $archDir -PathType Container) { $dlpTargets += @(Get-ChildItem -LiteralPath $archDir -Recurse -File -ErrorAction SilentlyContinue | ForEach-Object { [IO.Path]::GetRelativePath($here, $_.FullName) -replace '\\', '/' }) }
if ($dlpTargets.Count) {
    $dlp = $null
    try { $dlp = (& (Join-Path $PSScriptRoot 'dlp-gate.ps1') -Path $dlpTargets -Json 2>$null | Out-String) | ConvertFrom-Json } catch { }
    if (-not $dlp) { $gates.dlp = 'error' }
    elseif ($dlp.disabled) { $gates.dlp = 'disabled' }
    else {
        $gates.dlp = if ($dlp.passed) { 'passed' } else { 'failed' }
        if (-not $dlp.passed) {
            Add-Problem 'dlp-residual' 'bdd-docs/ 的產出有殘留的敏感資料樣式（只列類別與行號）' '刪掉那個檔，遮蔽後重產（敏感值換成占位符；DB 結果只留結構與筆數）；改完再跑一次' @($dlp.findings | ForEach-Object { "$($_.file)：$(@($_.categories | ForEach-Object { if ($_ -is [string]) { $_ } else { $_.type } }) -join '、')（行 $(@($_.lines) -join ',')）" })
        }
    }
}
$repos = @(Get-WorkspaceRepos $here)
$docsPrefix = ($DocsRoot -replace '\\', '/').Trim('/') + '/'
$changed = @(Get-WorkspaceChanges $here $docsPrefix | ForEach-Object { $_.rel })
if (-not $repos.Count) { $gates.guideline = 'no-git' }
elseif ($changed.Count) {
    $gl = $null
    try { $gl = (& (Join-Path $PSScriptRoot 'guideline-gate.ps1') -Path $changed -Json -MaxReport 50 2>$null | Out-String) | ConvertFrom-Json } catch { }
    $gates.guideline = if (-not $gl) { 'error' } else { $gl.status }
    if ($gl -and $gl.block_count -gt 0) {
        $gates.guideline = 'failed'
        Add-Problem 'guideline-block' "改過的檔違反 guidelines/rules.json 的 block 規則（$($gl.block_count) 處）" '交回 implementer（mode: fix）依規則修正；規則本身有誤就改 rules.json（或降為 warn）' @($gl.hits | Where-Object severity -eq 'block' | ForEach-Object { "$($_.file):$($_.line) —— $($_.rule)" })
    }
}

# ---- 5. 元件規範：這次的改動碰到的，spec.md 都要列（4.33.0） ----
# implementer／reviewer 只讀 spec.md「元件規範」那一行列的 guidelines/components/*.md。碰到 Kafka 卻沒列 kafka.md，
# 就是沒有人照團隊的 Kafka 標準寫、也沒有人照它審 —— 而測試照樣全綠。比對規則在 component-match.ps1（同一支給 ④⑤ 自查）。
if (Test-Path -LiteralPath 'guidelines/components' -PathType Container) {
    if (-not $repos.Count) { $gates.components = 'no-git' }
    else {
        $cm = $null
        try { $cm = (& (Join-Path $PSScriptRoot 'component-match.ps1') -Changed -FeatureId $FeatureId -DocsRoot $DocsRoot -Json 2>$null | Out-String) | ConvertFrom-Json } catch { }
        if (-not $cm -or $cm.error) { $gates.components = 'error' }
        else {
            $gates.components = if (@($cm.unlisted).Count -or @($cm.listed_missing).Count) { 'failed' } else { 'passed' }
            if (@($cm.unlisted).Count) {
                Add-Problem 'component-guideline-unlisted' 'spec.md 的「元件規範」沒列這次的改動碰到的元件規範' '補進 spec.md 的「元件規範」那一行；reviewer 的回報沒提到它（「元件規範漏列：」）就交回 reviewer（mode: code）對它再審一次 —— 沒有人照它審過' @($cm.unlisted | ForEach-Object { $n = $_; $t = @($cm.touched | Where-Object name -eq $n)[0]; "$n —— $(@(@($t.files | Select-Object -First 2) + @($t.dependencies | Select-Object -First 2 | ForEach-Object { "$($_.file) 加了 $($_.name)" })) -join '、')" })
            }
            if (@($cm.listed_missing).Count) {
                Add-Problem 'component-guideline-missing' 'spec.md 的「元件規範」列了 guidelines/components/ 沒有的檔' '更正那一行的檔名（打錯字，或那份規範已經刪了）' @($cm.listed_missing)
            }
        }
    }
}

# ---- 6. 架構：spec.md 的「架構」那一行（5.0.0） ----
# implementer／reviewer 只讀那一行列的 ADR。漏列一份適用的、或列了已被取代的，就是照少一份（或舊的）規矩寫、照它審 ——
# 測試照樣全綠，下一個 feature 的 ② 卻照新的那份排做法，系統裡就有兩種做法。比對規則在 architecture-check.ps1。
# 「這次改了什麼」用上面第 4 項同一份（Get-WorkspaceChanges）：改到沒列的 container，寫「架構：無」也擋得到。
if (Test-Path -LiteralPath "$archDir/c2-containers.md" -PathType Leaf) {
    $ac = $null
    $acArgs = @{ FeatureId = $FeatureId; Spec = $true; DocsRoot = $DocsRoot; Json = $true }
    if ($changed.Count) { $acArgs['Files'] = $changed }
    try { $ac = (& (Join-Path $PSScriptRoot 'architecture-check.ps1') @acArgs 2>$null | Out-String) | ConvertFrom-Json } catch { }
    if (-not $ac -or $ac.error) { $gates.architecture = 'error' }
    else {
        $gates.architecture = if ($ac.passed) { 'passed' } else { 'failed' }
        foreach ($p in @($ac.problems)) { Add-Problem $p.code $p.detail $p.fix @($p.items) }
    }
}

# ---- 7. 規範核對：每一條適用的 MUST，審核都要逐條判過（5.3.0） ----
# 讀的範圍跟 reviewer 同一份（lib/guidelines.ps1）：coding／testing／其他檔名每一條都要判；sql／api／frontend 可以整份寫「不適用」；
# 元件規範照 spec.md「元件規範」那一行。編號照位置 —— 審核之後改過規範檔、編號移了，這裡會報缺，重審一次就對得上。
$guideCheck = [ordered]@{ applicable = $false; must = 0; missing = @() }
if ((Test-Path -LiteralPath $GuidelineRoot -PathType Container) -and $reviewText) {
    $catalog = @(Get-GuidelineCatalog $GuidelineRoot @((Get-SpecComponents $specText).names))
    $guideCheck.must = (@($catalog | ForEach-Object { $_.must }) | Measure-Object).Count
    if ($guideCheck.must) {
        $guideCheck.applicable = $true
        $checks = Read-GuidelineChecks $reviewText
        $missingChecks = @()
        foreach ($g in $catalog) {
            if (-not $g.must.Count) { continue }
            if ($g.category -eq 'conditional' -and $checks.files.ContainsKey($g.file)) { continue }
            foreach ($m in $g.must) { if (-not $checks.ids.ContainsKey($m.id)) { $missingChecks += "$($m.id) $($m.text)" } }
        }
        $guideCheck.missing = $missingChecks
        if ($missingChecks.Count) {
            $why = if ($checks.found) { "review.md 的「規範核對」少了 $($missingChecks.Count) 條 MUST 沒判" } else { 'review.md 沒有「## 規範核對」一節（5.3.0 起逐條判每一條 MUST）' }
            Add-Problem 'guideline-check-missing' $why "交回 reviewer（mode: code）補：照 pwsh -NoProfile -File .codex/scripts/guideline-must.ps1 -FeatureId $FeatureId 的編號，每一條一行「符合／不適用 —— 理由／違反 —— 發現 N」；sql.md、api.md、frontend.md 整份無關可以寫一行「sql.md：不適用 —— 理由」" $missingChecks
        }
    }
}

$passed = $problems.Count -eq 0
$reminder ='「外部來源只用替身驗過」只在 implementer 的回傳裡，這支看不到 —— 有的話確認已寫進交付。'

if ($Json) {
    [pscustomobject]@{
        passed     = $passed
        feature_id = $FeatureId
        spec       = $specRel
        review     = [pscustomobject]@{ path = $reviewRel; verdict = $verdict }
        gherkin    = [pscustomobject]$gherkin
        delivery   = [pscustomobject]@{ sections = $sections.Count; required = @($required | ForEach-Object { $_.text }); missing = @($missing | ForEach-Object { $_.text }) }
        knownIssues = [pscustomobject]@{ path = $knownRel; required = @($knownIssues | ForEach-Object { $_.text }); missing = @($knownMissing | ForEach-Object { $_.text }) }
        gates      = [pscustomobject]$gates
        guidelines = [pscustomobject]$guideCheck
        problems   = @($problems)
        reminder   = $reminder
    } | ConvertTo-Json -Depth 6 -Compress
} elseif ($passed) {
    $g = if ($gherkin.applicable) { "gherkin-check 通過（$($features.Count) 個 .feature$(if ($manual.Count) { "，$($manual.Count) 條 @manual" })）" } else { '沒有 .feature（不適用）' }
    $v = if ($verdict -eq 'FAIL') { '審核 FAIL（每一項必修都已列進殘留風險）' } else { '審核 PASS' }
    $gl = switch ($gates.guideline) { "no-git" { "規範：不是 git、判不出改過的檔，沒掃" } $null { "規範：沒有改過的檔" } "no-rules" { "規範：沒有 rules.json" } "disabled" { "規範：已被 .gate-disabled 關閉" } default { "規範：通過" } }
    $dl = switch ($gates.dlp) { "disabled" { "殘留掃描：已被 .dlp-disabled 關閉" } $null { "殘留掃描：沒有產出" } default { "殘留掃描：通過" } }
    $cp = switch ($gates.components) { "passed" { "、元件規範：列齊了" } "no-git" { "、元件規範：不是 git、判不出改過的檔，沒比對" } "error" { "、元件規範：component-match 沒跑起來，沒比對" } default { "" } }
    $ar = switch ($gates.architecture) { "passed" { "、架構：通過" } "error" { "、架構：architecture-check 沒跑起來，沒核對" } default { "" } }
    $gk = if ($guideCheck.applicable) { "、規範核對：$($guideCheck.must) 條 MUST 都判過" } else { "" }
    "[delivery-check] OK — $FeatureId：$v、$g、交付一節列了 $($required.Count) 項要列的殘留風險；$dl、$gl$cp$ar$gk。"
    "  ! $reminder"
} else {
    [Console]::Error.WriteLine("[delivery-check] $FeatureId：$($problems.Count) 項沒過，先處理再交付：")
    foreach ($p in $problems) {
        [Console]::Error.WriteLine("  - $($p.code)：$($p.detail)")
        foreach ($i in $p.items) { [Console]::Error.WriteLine("      $i") }
        if ($p.omitted) { [Console]::Error.WriteLine("      …還有 $($p.omitted) 項") }
        [Console]::Error.WriteLine("    fix: $($p.fix)")
    }
}
exit $(if ($passed) { 0 } else { 2 })
