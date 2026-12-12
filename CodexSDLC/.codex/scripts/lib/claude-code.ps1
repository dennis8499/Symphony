# lib/claude-code.ps1
# Claude Code 那半（v5.1.0）：從 Codex 那份（唯一的來源）產生 Claude Code 讀的檔，以及裝進使用者那兩個檔的那一段。
# pack.ps1（產生）、sdlc.ps1（install／update）與 agent-lint.ps1（檢查 16）共用。
#
# 來源只有一份，兩邊才不會各自漂走：
#   .claude/agents/{name}.md   ← .codex/agents/{name}.toml 的 name／description ＋ developer_instructions 原文
#   .claude/skills/{name}/…    ← .agents/skills/{name}/ 逐位元組照抄
# 產生的時機是 pack（進發佈物、列進 manifest），install／update 就跟其他工具檔一樣處理（改過的先備份、這一版刪掉的會刪）。
# **不放進這個 repo**：這裡的 .claude/ 是維護者自己用 Claude Code 維護工具的設定，放進去它就把 implementer、reviewer
# 當成維護這個 repo 時的子代理。
#
# 使用者那半有兩個檔，都是使用者的，只動我們那一段：
#   CLAUDE.md               ← 一段受管理的區塊：匯入 AGENTS.md 與 Claude Code 專用的那一節（Claude Code 有 CLAUDE.md 時不讀 AGENTS.md）
#   .claude/settings.json   ← hooks（四支 gate）與 permissions（唯讀腳本免確認），內容是 .codex/bdd-workflow/claude-settings.json
#
# 這裡寫的工具名稱與 payload 形狀是 Claude Code 2.1.330 實測的（docs/claude-code-plan.md「lab」），不是合約。

$ClaudeAgentsDir   = '.claude/agents'
$ClaudeSkillsDir   = '.claude/skills'
$ClaudeSettingsRel = '.claude/settings.json'
$ClaudeFragmentRel = '.codex/bdd-workflow/claude-settings.json'
$ClaudeSectionRel  = '.codex/bdd-workflow/claude-code.md'
$ClaudeMdRel       = 'CLAUDE.md'
$ClaudeBlockRe     = '(?s)<!-- codex-sdlc:BEGIN.*?<!-- codex-sdlc:END -->'

# 子代理一律拿不到的工具。Claude Code 的子代理預設**可以**再委派（往下三層），而這套的規則是「子代理不得再委派」——
# Codex 那邊靠 max_depth 擋，這邊靠這一行。SendMessage 也拿掉：它能接回別的子代理，等於另一種委派。
# AskUserQuestion 不用列：Claude Code 對所有子代理都拿掉了。
$ClaudeAgentDisallowed = 'Agent, SendMessage'

# CLAUDE.md 的那一段。改了這裡，已安裝的專案下一次 update 會整段換掉（區塊以外的一個字都不動）。
function Get-ClaudeBlock([string]$nl = "`n") {
    return (@(
        '<!-- codex-sdlc:BEGIN —— 這一段由 .codex/scripts/sdlc.ps1 管理，install／update 會整段改寫；你自己的內容寫在這一段外面 -->',
        '@AGENTS.md',
        "@$ClaudeSectionRel",
        '<!-- codex-sdlc:END -->'
    ) -join $nl)
}

# toml 的 basic string（"…"）→ 字串。只處理這幾個 toml 會出現的跳脫。
function ConvertFrom-TomlBasicString([string]$s) {
    return [regex]::Replace($s, '\\(u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|["\\btnfr])', {
        param($m)
        $e = $m.Groups[1].Value
        switch -CaseSensitive ($e[0]) {
            'u' { return [string][char][Convert]::ToInt32($e.Substring(1), 16) }
            'U' { return [char]::ConvertFromUtf32([Convert]::ToInt32($e.Substring(1), 16)) }
            'b' { return "`b" } 't' { return "`t" } 'n' { return "`n" } 'f' { return "`f" } 'r' { return "`r" }
            default { return $e }
        }
    })
}

# YAML 的雙引號字串：description 可能含冒號、井號、引號，不加引號的話 frontmatter 會被讀成別的東西。
function ConvertTo-YamlQuoted([string]$s) {
    return '"' + ($s.Replace('\', '\\').Replace('"', '\"').Replace("`r", '\r').Replace("`n", '\n').Replace("`t", '\t')) + '"'
}

# 一份 agent toml → Claude Code 的子代理定義。解析不了（缺 name 或 developer_instructions）回 $null —— agent-lint 檢查 2 會報那一份。
# model 寫 inherit：Claude Code 沒寫 model 時用的是「子代理的預設模型」，不一定是主對話那一個；Codex 那邊沒釘就是跟主對話一樣。
# 第一期不帶調校（sdlc.config.json 的 model 是 Codex 的模型名，Claude Code 認不得），見 docs/claude-code-plan.md。
function ConvertTo-ClaudeAgent([string]$tomlText) {
    $name = [regex]::Match($tomlText, '(?m)^name\s*=\s*"((?:[^"\\]|\\.)*)"')
    $desc = [regex]::Match($tomlText, '(?m)^description\s*=\s*"((?:[^"\\]|\\.)*)"')
    $body = [regex]::Match($tomlText, "(?ms)^developer_instructions\s*=\s*'''\r?\n(.*?)'''")
    if (-not $name.Success -or -not $body.Success) { return $null }
    $nl = if ($tomlText -match "`r`n") { "`r`n" } else { "`n" }
    $head = @(
        '---',
        "name: $(ConvertFrom-TomlBasicString $name.Groups[1].Value)",
        "description: $(ConvertTo-YamlQuoted (ConvertFrom-TomlBasicString $(if ($desc.Success) { $desc.Groups[1].Value } else { '' })))",
        "disallowedTools: $ClaudeAgentDisallowed",
        'model: inherit',
        '---'
    ) -join $nl
    return $head + $nl + $body.Groups[1].Value
}

function ConvertTo-ClaudeRel([string]$root, [string]$full) {
    return ([IO.Path]::GetRelativePath($root, $full) -replace '\\', '/')
}

# 這個根目錄的 Claude Code 那半「應該有哪些檔、內容是什麼」：@{ rel = 內容（位元組） }，照 rel 排序。
# 子代理由 toml 算出來；skills 照抄位元組（換行、BOM 都照原樣 —— 兩邊讀到的是同一份）。
function Get-ClaudeExpectedFiles([string]$root) {
    $out = [ordered]@{}
    $enc = [Text.UTF8Encoding]::new($false)
    foreach ($t in @(Get-ChildItem -LiteralPath (Join-Path $root '.codex/agents') -Filter *.toml -File -ErrorAction SilentlyContinue | Sort-Object Name)) {
        $md = ConvertTo-ClaudeAgent ([IO.File]::ReadAllText($t.FullName))
        if ($null -ne $md) { $out["$ClaudeAgentsDir/$($t.BaseName).md"] = $enc.GetBytes($md) }
    }
    $skills = Join-Path $root '.agents/skills'
    if (Test-Path -LiteralPath $skills -PathType Container) {
        foreach ($f in @(Get-ChildItem -LiteralPath $skills -Recurse -File | Sort-Object FullName)) {
            $out["$ClaudeSkillsDir/$(ConvertTo-ClaudeRel $skills $f.FullName)"] = [IO.File]::ReadAllBytes($f.FullName)
        }
    }
    return $out
}

# 產生到 $dest（pack 的 staging）。回傳寫出的 rel。
function Export-ClaudeFiles([string]$root, [string]$dest) {
    $written = @()
    $expected = Get-ClaudeExpectedFiles $root
    foreach ($rel in $expected.Keys) {
        $full = Join-Path $dest $rel
        [void][IO.Directory]::CreateDirectory((Split-Path $full -Parent))
        [IO.File]::WriteAllBytes($full, $expected[$rel])
        $written += $rel
    }
    return $written
}

# 已經在這個根目錄裡、屬於這套的 Claude Code 檔（工具檔清單用）。只認「從這裡的 toml／skills 推得出名字」的那幾個 ——
# .claude/ 底下其他的子代理、skill 是使用者自己的，列進來就等於宣稱工具擁有它們：下一次升級會比對、備份、甚至刪掉。
function Get-ClaudeToolFiles([string]$root) {
    $out = @()
    foreach ($t in @(Get-ChildItem -LiteralPath (Join-Path $root '.codex/agents') -Filter *.toml -File -ErrorAction SilentlyContinue)) {
        $rel = "$ClaudeAgentsDir/$($t.BaseName).md"
        if (Test-Path -LiteralPath (Join-Path $root $rel) -PathType Leaf) { $out += $rel }
    }
    foreach ($d in @(Get-ChildItem -LiteralPath (Join-Path $root '.agents/skills') -Directory -ErrorAction SilentlyContinue)) {
        $cd = Join-Path $root "$ClaudeSkillsDir/$($d.Name)"
        if (Test-Path -LiteralPath $cd -PathType Container) {
            $out += @(Get-ChildItem -LiteralPath $cd -Recurse -File | ForEach-Object { ConvertTo-ClaudeRel $root $_.FullName })
        }
    }
    return $out
}

# 換行統一成 LF、去掉 BOM 之後比：同一份檔在 autocrlf 的機器上檢出成 CRLF，不算漂移。
function Get-ClaudeComparableText([byte[]]$bytes) {
    $t = [Text.UTF8Encoding]::new($false).GetString($bytes)
    return $t.TrimStart([char]0xFEFF) -replace "`r`n", "`n"
}

# Claude Code 的 matcher 判法（hooks 文件，2026-11-23 查）：只有英數、_、-、空白、逗號與 | 的是「完全相同的名稱清單」（以 | 或 , 分隔）；
# 有其他字元的是 JavaScript 正則、不錨定。.NET 的正則在這幾種寫法上跟 JavaScript 一樣。
function Test-ClaudeMatcher([string]$matcher, [string]$tool) {
    if (-not $matcher -or $matcher -eq '*') { return $true }
    if ($matcher -match '^[A-Za-z0-9_\- ,|]*$') {
        return [bool](@($matcher -split '[|,]' | ForEach-Object { $_.Trim() }) -ccontains $tool)
    }
    try { return [regex]::IsMatch($tool, $matcher) } catch { return $false }
}
