# component-match.ps1
# 元件規範（guidelines/components/*.md）什麼時候適用：用到的套件、碰到的路徑。檔頭格式見 lib/components.ps1。
#
# 三種用法：
#   （不帶參數）            ② sa-analyst 排做法之前：每份元件規範在這個專案「已經用到」嗎（依賴、命中的檔）。
#                           做法「新引進」一個元件，腳本看不出來 —— 那一半由 sa-analyst 照 keywords 判斷。
#   -Changed -FeatureId X   ④⑤ implementer／reviewer 收尾前、⑥ delivery-check：這次改過的檔碰到哪幾份，
#                           spec.md 的「元件規範」那一行有沒有列。沒列的 → exit 2：沒有人照那份規範寫、也沒有人照它審。
#   -Validate               doctor：檔頭寫壞的（寫壞的那份永遠不會被比對到，而且沒有任何症狀）。
#
# 「碰到」= 改過或新增的檔命中 paths，或 manifest（csproj／pom.xml／build.gradle／package.json…）**新增的那幾行**
# 提到 dependencies 裡的套件。只看新增的行：專案本來就用 Kafka、這次只是在 pom.xml 加了別的套件，不算碰到 Kafka。
#
# 唯讀。輸出只有檔名、套件名與路徑，不輸出任何檔案內容。
#
# Exit: 0 = 完成（-Changed -FeatureId：列齊了）；2 = 有沒列的、列了卻不存在的（-Validate：有寫壞的）；1 = 錯誤。

[CmdletBinding()]
param(
    [string]$Root = '.',
    [string]$GuidelineDir = 'guidelines',
    [string]$DocsRoot = 'bdd-docs',
    [switch]$Changed,
    [string]$FeatureId = '',
    [switch]$Validate,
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

. (Join-Path $PSScriptRoot 'lib/components.ps1')
. (Join-Path $PSScriptRoot 'lib/workspace-repos.ps1')
. (Join-Path $PSScriptRoot 'lib/source-files.ps1')
. (Join-Path $PSScriptRoot 'lib/node-project.ps1')

function Fail-Hard([string]$msg) {
    if ($Json) { [pscustomobject]@{ error = $msg } | ConvertTo-Json -Compress }
    else { [Console]::Error.WriteLine("[component-match] $msg") }
    exit 1
}

$Root = (Resolve-Path -LiteralPath $Root).Path
$gdir = if ([IO.Path]::IsPathRooted($GuidelineDir)) { $GuidelineDir } else { Join-Path $Root $GuidelineDir }
$all = @(Get-ComponentGuidelines $gdir $GuidelineDir)
$valid   = @($all | Where-Object valid)
$invalid = @($all | Where-Object { -not $_.valid })
$compRel = (($GuidelineDir -replace '\\', '/').TrimEnd('/')) + '/components'

function Write-InvalidWarnings {
    foreach ($c in $invalid) { [Console]::Error.WriteLine("  ! $($c.name)：檔頭有誤，不會被比對 —— $($c.errors -join '；')") }
}

# ---- -Validate ----
if ($Validate) {
    if ($Json) {
        [pscustomobject]@{ mode = 'validate'; count = $all.Count; invalid = @($invalid | ForEach-Object { [pscustomobject]@{ name = $_.name; errors = @($_.errors) } }) } | ConvertTo-Json -Depth 5 -Compress
    } elseif ($invalid.Count) {
        [Console]::Error.WriteLine("[component-match] $compRel/ 有 $($invalid.Count) 份檔頭寫壞了（格式見 .codex/bdd-workflow/guidelines-guide.md）：")
        Write-InvalidWarnings
    } else {
        "[component-match] OK — $compRel/ 的 $($all.Count) 份檔頭都看得懂。"
    }
    exit $(if ($invalid.Count) { 2 } else { 0 })
}

function ConvertTo-Out($c, $extra) {
    $o = [ordered]@{ name = $c.name; path = $c.path; keywords = @($c.keywords) }
    foreach ($k in $extra.Keys) { $o[$k] = $extra[$k] }
    return [pscustomobject]$o
}

# ---- -Changed：這次的改動碰到哪幾份 ----
if ($Changed) {
    $spec = $null
    if ($FeatureId) {
        if ($FeatureId -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]*$') { Fail-Hard "feature-id「$FeatureId」不合法 —— 是 bdd-docs/ 底下那個目錄名" }
        $specPath = Join-Path (Join-Path (Join-Path $Root $DocsRoot) $FeatureId) 'spec.md'
        if (-not (Test-Path -LiteralPath $specPath -PathType Leaf)) { Fail-Hard "找不到 $DocsRoot/$FeatureId/spec.md" }
        $spec = Get-SpecComponents ([IO.File]::ReadAllText($specPath))
    }
    $isGit = @(Get-WorkspaceRepos $Root).Count -gt 0
    $skip = @((($DocsRoot -replace '\\', '/').Trim('/') + '/'), ((($GuidelineDir -replace '\\', '/').Trim('/')) + '/'), '.codex/', '.agents/')
    $changes = @(Get-WorkspaceChanges $Root | Where-Object { $r = $_.rel; -not @($skip | Where-Object { $r.StartsWith($_) }).Count })

    # manifest 新增與刪除的那幾行（未追蹤的整份都是新增）。改到同一行（版本號、同一行還有別的套件）時 git 把整行算成
    # 一刪一增 —— 所以「這次加的套件」= 新增行提到的、減掉刪除行也提到的。
    $added = @{}; $removed = @{}
    foreach ($ch in @($changes | Where-Object { Test-ManifestFile $_.rel })) {
        if ($ch.untracked) { $added[$ch.rel] = @([IO.File]::ReadAllLines((Join-Path $Root $ch.rel))); $removed[$ch.rel] = @() }
        else {
            $d = @((Invoke-GitUtf8 $ch.top @('diff', '-U0', 'HEAD', '--', $ch.path)).lines)
            $added[$ch.rel]   = @($d | Where-Object { $_.StartsWith('+') -and -not $_.StartsWith('+++') } | ForEach-Object { $_.Substring(1) })
            $removed[$ch.rel] = @($d | Where-Object { $_.StartsWith('-') -and -not $_.StartsWith('---') } | ForEach-Object { $_.Substring(1) })
        }
    }

    $touched = @()
    foreach ($c in $valid) {
        $files = @($changes | Where-Object { Test-ComponentPath $c $_.rel } | ForEach-Object { $_.rel })
        $deps = @()
        foreach ($k in $added.Keys) {
            $before = @(Find-ComponentDependencyTokens $c $removed[$k])
            foreach ($n in (Find-ComponentDependencyTokens $c $added[$k])) { if ($n -notin $before) { $deps += [pscustomobject]@{ name = $n; file = $k } } }
        }
        if ($files.Count -or $deps.Count) { $touched += ConvertTo-Out $c ([ordered]@{ files = @($files | Select-Object -First 5); file_count = $files.Count; dependencies = @($deps) }) }
    }

    $unlisted = @(); $listedMissing = @()
    if ($spec) {
        $unlisted = @($touched | Where-Object { $_.name -notin $spec.names } | ForEach-Object { $_.name })
        $have = @($all | ForEach-Object { $_.name })
        $listedMissing = @($spec.names | Where-Object { $_ -notin $have })
    }
    $failed = ($unlisted.Count + $listedMissing.Count) -gt 0

    if ($Json) {
        [pscustomobject]@{
            mode = 'changed'; git = $isGit; changed_count = $changes.Count; feature_id = $FeatureId
            touched = @($touched); listed = @(if ($spec) { $spec.names }); has_line = [bool]($spec -and $spec.hasLine)
            unlisted = @($unlisted); listed_missing = @($listedMissing)
            invalid = @($invalid | ForEach-Object { [pscustomobject]@{ name = $_.name; errors = @($_.errors) } })
        } | ConvertTo-Json -Depth 6 -Compress
    } else {
        $why = { param($t) @(@($t.files | Select-Object -First 2) + @($t.dependencies | Select-Object -First 2 | ForEach-Object { "$($_.file) 加了 $($_.name)" })) -join '、' }
        if (-not $isGit) { [Console]::Error.WriteLine('[component-match] 不是 git —— 判不出這次改過哪些檔，沒比對。') }
        elseif (-not $all.Count) { "[component-match] 沒有 $compRel/ —— 沒有元件規範。" }
        elseif ($failed) {
            [Console]::Error.WriteLine("[component-match] spec.md 的「元件規範」沒列齊：")
            foreach ($n in $unlisted) {
                $t = @($touched | Where-Object name -eq $n)[0]
                [Console]::Error.WriteLine("  - $n 沒列，這次的改動碰到它（$(& $why $t)）")
            }
            foreach ($n in $listedMissing) { [Console]::Error.WriteLine("  - $n 列了，但 $compRel/ 沒有這個檔（打錯字，或規範被刪了）") }
            [Console]::Error.WriteLine("    fix: 先讀 $compRel/ 底下沒列的那幾份、照它檢查這次的改動，回報時在「風險與待確認」寫「元件規範漏列：{檔名}」—— orchestrator 會補進 spec.md。列了卻不存在的，回報給 orchestrator 更正那一行。")
        } elseif ($touched.Count) {
            "[component-match] OK — 這次的改動碰到 $(@($touched | ForEach-Object { $_.name }) -join '、')$(if ($spec) { '，spec.md 都列了' })。"
        } else {
            "[component-match] OK — 這次的改動沒碰到任何元件規範。"
        }
        Write-InvalidWarnings
    }
    exit $(if ($failed) { 2 } else { 0 })
}

# ---- 預設：每份元件規範，這個專案已經用到了嗎 ----
$out = @()
if ($valid.Count) {
    $exclude = @('.git', 'node_modules', 'bin', 'obj', 'packages', '.vs', 'TestResults', 'target', 'build', 'out', 'dist', 'bdd-docs', '.codex', '.agents') + $script:NodeGeneratedDirs
    $gPrefix = (($GuidelineDir -replace '\\', '/').Trim('/')) + '/'
    $files = [Collections.Generic.List[string]]::new()
    foreach ($f in (Get-WorkspaceFiles -Root $Root -ExcludeDirs $exclude)) {   # 回傳的是一整個 List：不能接 pipeline（只會跑一次）
        $rel = Get-WorkspaceRelPath $Root $f.FullName
        if (-not $rel.StartsWith($gPrefix)) { $files.Add($rel) }
    }
    $manifests = @($files | Where-Object { Test-ManifestFile $_ })
    $declared = @{}
    foreach ($m in $manifests) { $declared[$m] = @(Get-ManifestDependencies (Join-Path $Root $m)) }
    foreach ($c in $valid) {
        $deps = @()
        foreach ($m in $manifests) { foreach ($n in (Find-ComponentDependencies $c $declared[$m])) { $deps += [pscustomobject]@{ name = $n; file = $m } } }
        $hit = @($files | Where-Object { Test-ComponentPath $c $_ })
        $out += ConvertTo-Out $c ([ordered]@{ used = ($deps.Count + $hit.Count) -gt 0; dependencies = @($deps | Select-Object -First 5); file_count = $hit.Count; files = @($hit | Select-Object -First 3) })
    }
}

if ($Json) {
    [pscustomobject]@{ mode = 'project'; components = @($out); invalid = @($invalid | ForEach-Object { [pscustomobject]@{ name = $_.name; errors = @($_.errors) } }) } | ConvertTo-Json -Depth 6 -Compress
} elseif (-not $all.Count) {
    "[component-match] 沒有 $compRel/ —— 沒有元件規範，「元件規範」那一行寫「無」。"
} else {
    "[component-match] $compRel/ 有 $($all.Count) 份元件規範："
    foreach ($o in $out) {
        $kw = if (@($o.keywords).Count) { "（keywords：$($o.keywords -join '、')）" } else { '' }
        if ($o.used) {
            $bits = @()
            if (@($o.dependencies).Count) { $bits += "依賴 $(@($o.dependencies | ForEach-Object { "$($_.name)（$($_.file)）" }) -join '、')" }
            if ($o.file_count) { $bits += "路徑命中 $($o.file_count) 個檔（$($o.files -join '、')$(if ($o.file_count -gt 3) { '…' })）" }
            "  - $($o.name)：專案用到 —— $($bits -join '；')$kw"
        } else {
            "  - $($o.name)：專案沒用到 —— 做法引進它時才適用$kw"
        }
    }
    Write-InvalidWarnings
}
exit 0
