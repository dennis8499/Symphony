# lib/components.ps1
# 元件規範（guidelines/components/*.md）：檔頭解析、專案依賴收集、「這次的改動碰到哪個元件」。
# component-match.ps1、agent-lint.ps1（檢查 8）共用；delivery-check 透過 component-match -Json 用它。
#
# 為什麼要有：guidelines/ 的五個固定檔名（api／sql／coding／testing／frontend）是「每次都讀、或照領域讀」的規範。
# Kafka、Redis、檔案上傳這類「團隊定好標準用法」的元件，只在改動碰到它時才該讀 —— 寫進 coding.md 的話
# sa-analyst 排做法時看不到（設計在 ② 就定了），沒碰到 Kafka 的需求也每次付那段 token。
# 所以元件規範各自宣告「什麼時候適用」，由這支判斷已經用到的那一半，sa-analyst 判斷做法新引進的那一半。
#
# 檔頭格式（刻意只認這個子集，不引 YAML 套件 —— hook 與 lint 要在沒有任何模組的機器上照跑）：
#
#   ---
#   applies-when:
#     dependencies: [spring-kafka, Confluent.Kafka*, kafkajs]   # 套件名；* 是萬用字元；比對不分大小寫
#     paths: ["**/messaging/**", "**/*Consumer.*"]              # 同 rules.json 的 applies-to
#     keywords: [kafka, topic, consumer group]                  # 給 sa-analyst 判斷「做法會不會引進它」，腳本不比對
#   ---
#
# 三個 key 至少一個有值。只有 keywords 的元件規範，機械那一半（delivery-check）永遠不會命中 —— 合法，但只靠判斷。

$script:ComponentKeys = @('dependencies', 'paths', 'keywords')
$script:ComponentNameRe = '^[a-z0-9][a-z0-9-]*\.md$'   # spec.md 的「元件規範」那一行靠檔名認，所以檔名要能被一條 regex 抽出來

# glob → regex。同 guideline-gate 的 ConvertTo-GlobRegex（`**/` 跨層、`*` 單層內、`?`）。
function ConvertTo-ComponentGlobRegex([string]$glob) {
    $s = [regex]::Escape(($glob -replace '\\', '/'))
    $s = $s -replace '\\\*\\\*/', '(?:.*/)?'
    $s = $s -replace '\\\*\\\*',  '.*'
    $s = $s -replace '\\\*',      '[^/]*'
    $s = $s -replace '\\\?',      '[^/]'
    return "^$s$"
}

# 套件名 → 整個名字的 regex（`*` 可以是任何套件名字元）。
function ConvertTo-DependencyRegex([string]$name) {
    $s = [regex]::Escape($name) -replace '\\\*', '[\w.\-/@]*'
    return "(?i)^$s$"
}

# 同一個套件名出現在 manifest 的某一行裡（用於 diff 新增的那幾行）：前後不能再接套件名字元，
# 否則 `kafka` 會命中 `kafka-streams-test-utils` 以外的每一個帶 kafka 字樣的東西。
function ConvertTo-DependencyTokenRegex([string]$name) {
    $s = [regex]::Escape($name) -replace '\\\*', '[\w.\-/@]*'
    return "(?i)(?<![\w.\-/@])$s(?![\w.\-/@])"
}

function ConvertFrom-ComponentList([string]$raw) {
    $raw = $raw.Trim()
    if ($raw -eq '') { return , @() }
    if (-not ($raw.StartsWith('[') -and $raw.EndsWith(']'))) { return $null }
    $inner = $raw.Substring(1, $raw.Length - 2).Trim()
    if ($inner -eq '') { return , @() }
    $items = @($inner -split ',' | ForEach-Object { $_.Trim().Trim('"', "'").Trim() } | Where-Object { $_ })
    return , $items
}

# 回傳一筆：name、path、valid、errors、dependencies、paths、keywords。不擲例外：壞掉的檔頭也要列得出來（lint／doctor 報它）。
function Read-ComponentGuideline([string]$file, [string]$displayPath = '') {
    $name = [IO.Path]::GetFileName($file)
    $rec = [ordered]@{
        name = $name; path = $(if ($displayPath) { $displayPath } else { $file }); valid = $false; errors = @()
        dependencies = @(); paths = @(); keywords = @()
    }
    $errs = @()
    # -c：-match 預設不分大小寫，Redis.md 會被放過
    if ($name -cnotmatch $script:ComponentNameRe) { $errs += "檔名「$name」要是小寫英數與連字號（例：kafka.md）—— spec.md 的「元件規範」那一行靠檔名認" }
    $text = ''
    try { $text = [IO.File]::ReadAllText($file) -replace "`r`n", "`n" } catch { $errs += '讀不到這個檔' }
    $text = $text.TrimStart([char]0xFEFF)
    $lines = @($text -split "`n")
    if (-not $lines.Count -or $lines[0].Trim() -ne '---') {
        $errs += '第一行要是 ---（檔頭宣告 applies-when；沒有檔頭，沒有人判斷得出它什麼時候適用）'
    } else {
        $end = -1
        for ($i = 1; $i -lt $lines.Count; $i++) { if ($lines[$i].Trim() -eq '---') { $end = $i; break } }
        if ($end -lt 0) { $errs += '檔頭沒有結尾的 ---' }
        else {
            $sawRoot = $false; $seen = @{}
            for ($i = 1; $i -lt $end; $i++) {
                $l = $lines[$i] -replace '\s+#.*$', ''
                if ($l.Trim() -eq '' -or $l.Trim().StartsWith('#')) { continue }
                if ($l -match '^applies-when:\s*$') { $sawRoot = $true; continue }
                $m = [regex]::Match($l, '^\s+([a-z-]+):\s*(.*)$')
                if (-not $sawRoot -or -not $m.Success) { $errs += "檔頭第 $($i + 1) 行看不懂：只認 applies-when: 底下縮排的 dependencies／paths／keywords: [a, b]"; continue }
                $key = $m.Groups[1].Value
                if ($key -notin $script:ComponentKeys) { $errs += "檔頭不認得「$key」（只認 $($script:ComponentKeys -join '／')）"; continue }
                $vals = ConvertFrom-ComponentList $m.Groups[2].Value
                if ($null -eq $vals) { $errs += "「$key」要寫成一行的清單：[a, b]"; continue }
                $seen[$key] = $true
                $rec[$key] = @($vals)
            }
            if (-not $sawRoot) { $errs += '檔頭沒有 applies-when:' }
            elseif (-not (@($rec.dependencies) + @($rec.paths) + @($rec.keywords)).Count) {
                $errs += 'applies-when 的 dependencies／paths／keywords 全是空的 —— 沒有任何情況會讀到它'
            }
            $body = ($lines[($end + 1)..($lines.Count - 1)] -join "`n")
            if ($end + 1 -ge $lines.Count -or $body.Trim() -eq '') { $errs += '檔頭之後沒有內容' }
        }
    }
    $rec.errors = @($errs)
    $rec.valid = ($errs.Count -eq 0)
    return [pscustomobject]$rec
}

# $displayDir：輸出裡怎麼稱呼 guidelines/（預設同 $guidelineDir）—— 收據只給相對路徑，不給本機的完整路徑。
function Get-ComponentGuidelines([string]$guidelineDir, [string]$displayDir = '') {
    $dir = Join-Path $guidelineDir 'components'
    if (-not (Test-Path -LiteralPath $dir -PathType Container)) { return @() }
    $rel = (($(if ($displayDir) { $displayDir } else { $guidelineDir }) -replace '\\', '/').TrimEnd('/')) + '/components'
    return @(Get-ChildItem -LiteralPath $dir -Filter *.md -File -ErrorAction SilentlyContinue | Sort-Object Name |
             Where-Object { $_.Name -ne 'README.md' } |
             ForEach-Object { Read-ComponentGuideline $_.FullName "$rel/$($_.Name)" })
}

# ---- 依賴：manifest 裡宣告了哪些套件 ----
$script:ManifestPatterns = @('*.csproj', 'Directory.Packages.props', 'Directory.Build.props', 'packages.config', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'package.json')

function Test-ManifestFile([string]$rel) {
    $n = [IO.Path]::GetFileName($rel)
    foreach ($p in $script:ManifestPatterns) { if ($n -like $p) { return $true } }
    return $false
}

# 一個 manifest 宣告的套件名（.NET 的 Include／id、Maven 的 groupId 與 artifactId、Gradle 的 group 與 artifact、npm 的鍵）。
# 註解掉的不算 —— 同 repo-index 的理由：註解掉的套件不是現況。
function Get-ManifestDependencies([string]$file) {
    $n = [IO.Path]::GetFileName($file)
    $raw = ''
    try { $raw = [IO.File]::ReadAllText($file) } catch { return @() }
    $names = @()
    if ($n -eq 'package.json') {
        try {
            $pkg = $raw | ConvertFrom-Json -AsHashtable -ErrorAction Stop
            foreach ($k in 'dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies') {
                if ($pkg[$k] -is [Collections.IDictionary]) { $names += @($pkg[$k].Keys) }
            }
        } catch { }
        return @($names | Sort-Object -Unique)
    }
    $x = $raw
    if ($n -match '(?i)\.(csproj|props|xml|config)$' -or $n -eq 'pom.xml') { $x = [regex]::Replace($x, '(?s)<!--.*?-->', '') }
    else { $x = [regex]::Replace([regex]::Replace($x, '(?s)/\*.*?\*/', ''), '(?m)//.*$', '') }
    if ($n -like '*.csproj' -or $n -like '*.props') {
        $names += @([regex]::Matches($x, '<Package(?:Reference|Version)\s+(?:Update|Include)="([^"]+)"') | ForEach-Object { $_.Groups[1].Value })
    } elseif ($n -eq 'packages.config') {
        $names += @([regex]::Matches($x, '<package\s+id="([^"]+)"') | ForEach-Object { $_.Groups[1].Value })
    } elseif ($n -eq 'pom.xml') {
        $names += @([regex]::Matches($x, '<(?:artifactId|groupId)>\s*([^<\s]+)\s*</(?:artifactId|groupId)>') | ForEach-Object { $_.Groups[1].Value })
    } else {
        foreach ($m in [regex]::Matches($x, '["'']([\w.\-]+):([\w.\-]+)(?::[^"'']*)?["'']')) { $names += $m.Groups[1].Value; $names += $m.Groups[2].Value }
    }
    return @($names | Sort-Object -Unique)
}

# 元件宣告的套件名，哪幾個出現在這份清單裡。
function Find-ComponentDependencies($component, [string[]]$declared) {
    $hit = @()
    foreach ($d in @($component.dependencies)) {
        $re = ConvertTo-DependencyRegex $d
        $hit += @($declared | Where-Object { $_ -match $re })
    }
    return @($hit | Sort-Object -Unique)
}

# 這幾行（manifest 新增的行）提到元件宣告的哪幾個套件名。
function Find-ComponentDependencyTokens($component, [string[]]$lines) {
    $hit = @()
    $text = $lines -join "`n"
    foreach ($d in @($component.dependencies)) {
        foreach ($m in [regex]::Matches($text, (ConvertTo-DependencyTokenRegex $d))) { $hit += $m.Value }
    }
    return @($hit | Sort-Object -Unique)
}

function Test-ComponentPath($component, [string]$rel) {
    $rel = $rel -replace '\\', '/'
    foreach ($g in @($component.paths)) { if ($rel -match (ConvertTo-ComponentGlobRegex $g)) { return $true } }
    return $false
}

# spec.md 的「元件規範」那一行（每一次迭代各一行也可以）：列了哪些檔名、有沒有寫這一行。
# `元件規範：guidelines/components/kafka.md、guidelines/components/redis.md` 或 `元件規範：無`；括號裡的理由照寫無妨。
function Get-SpecComponents([string]$specText) {
    $lines = @([regex]::Matches(($specText -replace "`r`n", "`n"), '(?m)^\s*(?:[-*]\s*)?\**元件規範\**\s*[:：]\s*(.*)$') | ForEach-Object { $_.Groups[1].Value })
    $names = @()
    foreach ($l in $lines) { $names += @([regex]::Matches($l, '(?<![\w-])([a-z0-9][a-z0-9-]*\.md)') | ForEach-Object { $_.Groups[1].Value }) }
    return [pscustomobject]@{ hasLine = ($lines.Count -gt 0); names = @($names | Sort-Object -Unique) }
}
