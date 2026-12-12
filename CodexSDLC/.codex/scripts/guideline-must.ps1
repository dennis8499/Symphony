# guideline-must.ps1
# 列出 guidelines/ 每一份規範的條文與編號（5.3.0）。唯讀。
#
#   reviewer   ：「## 規範核對」照這份的編號，讀了的那幾份每一條 MUST 寫一行判定；delivery-check 照同一份逐條核對。
#   implementer：回報 completed 之前（修正輪也一樣）照這份逐條對這次的 diff。
#   review-learning：使用者問「為什麼沒照這條」時，先看那條在不在清單上、是 MUST 還是 SHOULD、寫錯了地方沒有。
#
# 為什麼要有它：規範只在動手前讀一次，寫到後面就被沖淡；事後被問又認得出那一條 —— 缺的是逐條對照。
# 編號規則與讀取對象見 lib/guidelines.ps1。帶 -FeatureId 時多列 spec.md「元件規範」那一行列的 guidelines/components/*.md。
#
# Exit: 0 = 列出來了（沒有 guidelines/ 也是 0）；1 = 給了 -FeatureId 卻找不到 spec.md。

[CmdletBinding()]
param(
    [string]$FeatureId,
    [string]$GuidelineDir = 'guidelines',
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

. (Join-Path $PSScriptRoot 'lib/guidelines.ps1')
. (Join-Path $PSScriptRoot 'lib/components.ps1')

$components = @()
if ($FeatureId) {
    if ($FeatureId -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]*$') { [Console]::Error.WriteLine("[guideline-must] feature-id「$FeatureId」不合法"); exit 1 }
    $specRel = "$(($DocsRoot -replace '\\', '/').TrimEnd('/'))/$FeatureId/spec.md"
    if (-not (Test-Path -LiteralPath $specRel -PathType Leaf)) { [Console]::Error.WriteLine("[guideline-must] 找不到 $specRel"); exit 1 }
    $components = @((Get-SpecComponents ([IO.File]::ReadAllText((Resolve-Path -LiteralPath $specRel).Path))).names)
}
$catalog = @(Get-GuidelineCatalog $GuidelineDir $components)

if ($Json) {
    [pscustomobject]@{
        guidelines = (Test-Path -LiteralPath $GuidelineDir -PathType Container)
        files      = @($catalog | ForEach-Object {
            [pscustomobject]@{ file = $_.file; category = $_.category; when = $_.when
                               must = @($_.must | ForEach-Object { [pscustomobject]@{ id = $_.id; text = $_.text; line = $_.line } })
                               should = @($_.should | ForEach-Object { [pscustomobject]@{ id = $_.id; text = $_.text; line = $_.line } })
                               excluded = @($_.excluded | ForEach-Object { [pscustomobject]@{ heading = $_.heading; text = $_.text; line = $_.line } })
                               must_tag_outside = @($_.tagOutside | ForEach-Object { $_.id }) }
        })
    } | ConvertTo-Json -Depth 6 -Compress
    exit 0
}

if (-not (Test-Path -LiteralPath $GuidelineDir -PathType Container)) { "[guideline-must] 沒有 $GuidelineDir/ —— 沒有團隊規範，照驗收條件與專案慣例做。"; exit 0 }
if (-not $catalog.Count) { "[guideline-must] $GuidelineDir/ 底下沒有規範檔（README.md 不算）。"; exit 0 }

"[guideline-must] $GuidelineDir/ 的條文。規範核對與自查照這裡的編號，一條 MUST 一行：符合／不適用 —— 理由／違反 —— 發現 N。"
foreach ($g in $catalog) {
    $note = if ($g.category -eq 'conditional') { "；整份跟這次無關就寫一行「$($g.file)：不適用 —— 理由」" } else { '' }
    "$($g.file)（$($g.when)$note）：MUST $($g.must.Count)、SHOULD $($g.should.Count)"
    foreach ($i in $g.must)   { "  $($i.id) $($i.text)" }
    foreach ($i in $g.should) { "  $($i.id) $($i.text)" }
    foreach ($x in $g.excluded) { "  ! 第 $($x.line) 行寫在「$($x.heading)」底下，像規範卻不會被照做：$($x.text)" }
    foreach ($t in $g.tagOutside) { "  ! $($t.id) 標了強制，卻不在 ## MUST 底下 —— 只會被當成 SHOULD" }
}
exit 0
