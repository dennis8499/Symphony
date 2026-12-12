# test-claude-code.ps1
# Claude Code 那半（lib/claude-code.ps1、sdlc.ps1 的 install／update／apply、agent-lint 檢查 16 在已安裝專案裡的那一半）。
# 這一組守的全部是「Codex 這邊一切正常、Claude Code 那邊靜默失效」的形狀：
#
#   產生出來的子代理跟 toml 不一樣        → 同一個 repo 裡兩種人跑兩套規則，誰都看不出來
#   CLAUDE.md 沒有那一段                 → Claude Code 有 CLAUDE.md 時不讀 AGENTS.md，整套流程不會啟動
#   .claude/settings.json 沒有那幾支 hook → gate 一條都不跑，而且沒有任何提示
#   覆蓋了使用者自己的同名子代理         → 他的 reviewer 不見了（或反過來：流程用了他的 reviewer）
#   動了使用者那兩個檔的其他內容         → 每次升級都改到他的設定

. (Join-Path (Get-Location) '.codex/scripts/lib/claude-code.ps1')

$CcRoot = Join-Path ([IO.Path]::GetTempPath()) 'codex-sdlc-claude-tests'
$CcUtf8 = [Text.UTF8Encoding]::new($false)

function New-CcFile([string]$path, [string]$content) {
    [void][IO.Directory]::CreateDirectory((Split-Path $path -Parent))
    [IO.File]::WriteAllText($path, $content, $CcUtf8)
}

# 一份跟 pack 產出同形的發佈物：這個 repo 的工具檔，加上 pack 在 staging 裡做的那一步（Export-ClaudeFiles）。
# 用真的檔，測的才是會出貨的那一份（四支 hook、三個子代理、所有 skill、真的 agent-lint）。
# -CodexOnly = 只有 Codex 的那一份（codex-sdlc-{版本}.zip，5.1.0 起照原本的方式、沒有 .claude/）。
function New-CcRelease([string]$Name = 'rel', [string]$Version, [switch]$CodexOnly) {
    $root = Join-Path $CcRoot $Name
    Remove-Item $root -Recurse -Force -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Path $root -Force | Out-Null
    foreach ($d in '.codex', '.agents', 'guidelines') { Copy-Item (Join-Path (Get-Location) $d) (Join-Path $root $d) -Recurse -Force }
    Copy-Item (Join-Path (Get-Location) 'AGENTS.md') $root
    Remove-Item (Join-Path $root '.codex/scripts/tests') -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item (Join-Path $root '.codex/bdd-workflow/manifest.json') -Force -ErrorAction SilentlyContinue
    if ($Version) {
        $vf = Join-Path $root '.codex/bdd-workflow/bdd-workflow-version.json'
        $v = Get-Content $vf -Raw -Encoding UTF8 | ConvertFrom-Json
        $old = [string]$v.'contract-version'
        $v.'contract-version' = $Version
        [IO.File]::WriteAllText($vf, ($v | ConvertTo-Json -Depth 6), $CcUtf8)
        foreach ($f in 'AGENTS.md', '.codex/config.toml') {
            $p = Join-Path $root $f
            [IO.File]::WriteAllText($p, ([IO.File]::ReadAllText($p).Replace("v$old", "v$Version")), $CcUtf8)
        }
    }
    if (-not $CodexOnly) { [void](Export-ClaudeFiles $root $root) }
    return $root
}

function New-CcTarget([string]$Name = 'proj') {
    $p = Join-Path $CcRoot $Name
    Remove-Item $p -Recurse -Force -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Path $p -Force | Out-Null
    return $p
}

# 用**發佈物自己的** sdlc.ps1（跟 README 教的一樣）。編輯器家目錄、codex、claude 都隔離：不碰這台機器上真正的東西。
function Invoke-CcSdlc([string]$Release, [string]$Cmd, [hashtable]$Params = @{}) {
    $p = @{ Command = $Cmd; Json = $true; EditorHome = (Join-Path $CcRoot 'editor-home') }
    foreach ($k in $Params.Keys) { $p[$k] = $Params[$k] }
    $r = Invoke-Script (Join-Path $Release '.codex/scripts/sdlc.ps1') -Params $p
    $j = $null
    try { $j = $r.stdout.Trim() | ConvertFrom-Json } catch { throw "-Json 輸出不是 JSON：$($r.stdout) / stderr: $($r.stderr)" }
    return $j
}

# 在已安裝的專案裡跑它自己的 agent-lint（doctor 也是這樣叫的）。
function Invoke-CcLint([string]$Target) {
    Push-Location $Target
    try { return Invoke-Script '.codex/scripts/agent-lint.ps1' -Params @{ CodexHome = '' } }
    finally { Pop-Location }
}

function Get-CcSettings([string]$Target) { return (Get-Content (Join-Path $Target '.claude/settings.json') -Raw -Encoding UTF8 | ConvertFrom-Json) }
function Get-CcOwnHooks($settings) {
    return @(foreach ($ev in $settings.hooks.PSObject.Properties) { foreach ($g in @($ev.Value)) { foreach ($h in @($g.hooks)) { if ([string]$h.command -match '\.codex/scripts/(handoff-lint|dlp-gate|guideline-gate|build-check)\.ps1') { $h } } } })
}

Describe-Suite 'claude-code / 產生器：一份來源，產生 Claude Code 讀的那一份' {

    It-Should '三個 toml → 子代理定義：frontmatter 照抄 name／description、拿掉 Agent 與 SendMessage、model 跟主對話；本文跟 developer_instructions 逐字相同' {
        foreach ($t in Get-ChildItem '.codex/agents' -Filter *.toml) {
            $toml = [IO.File]::ReadAllText($t.FullName)
            $md = ConvertTo-ClaudeAgent $toml
            Assert-True ($null -ne $md) "$($t.Name) 產生不出來"
            $lines = $md -split "`r?`n"
            Assert-Equal '---' $lines[0]
            Assert-Equal "name: $($t.BaseName)" $lines[1]
            $desc = [regex]::Match($toml, '(?m)^description\s*=\s*"((?:[^"\\]|\\.)*)"').Groups[1].Value
            Assert-Equal "description: `"$desc`"" $lines[2] "$($t.Name) 的 description 沒照抄"
            Assert-Equal 'disallowedTools: Agent, SendMessage' $lines[3] '子代理拿得到 Agent 就能再委派（Claude Code 預設允許三層）'
            Assert-Equal 'model: inherit' $lines[4]
            Assert-Equal '---' $lines[5]
            $body = [regex]::Match($toml, "(?ms)^developer_instructions\s*=\s*'''\r?\n(.*?)'''").Groups[1].Value
            Assert-True ($md.EndsWith($body)) "$($t.Name) 的本文跟 developer_instructions 不一樣"
            Assert-True ($md.Length -eq ($md.IndexOf($body) + $body.Length)) "$($t.Name) 的本文後面多了東西"
        }
    }

    It-Should 'description 有冒號、引號、反斜線 → YAML 字串照樣讀得回原文' {
        $toml = "name = `"x`"`ndescription = `"a: \`"b\`" c\\d # e`"`nsandbox_mode = `"danger-full-access`"`ndeveloper_instructions = '''`n# x`n'''`n"
        $md = ConvertTo-ClaudeAgent $toml
        Assert-Match '(?m)^description: "a: \\"b\\" c\\\\d # e"$' $md "跳脫錯了：$md"
    }

    It-Should '缺 developer_instructions 的 toml → 不產生（agent-lint 檢查 2 會報那一份）' {
        Assert-True ($null -eq (ConvertTo-ClaudeAgent "name = `"x`"`ndescription = `"d`"`n")) '解析不了的 toml 產生了一份空殼'
    }

    It-Should 'skills 逐位元組照抄（換行、BOM 都照原樣）' {
        $exp = Get-ClaudeExpectedFiles (Get-Location).Path
        $n = 0
        foreach ($f in Get-ChildItem '.agents/skills' -Recurse -File) {
            $rel = '.claude/skills/' + ([IO.Path]::GetRelativePath((Join-Path (Get-Location) '.agents/skills'), $f.FullName) -replace '\\', '/')
            Assert-True $exp.Contains($rel) "$rel 沒有產生"
            Assert-True ([Linq.Enumerable]::SequenceEqual([byte[]]$exp[$rel], [IO.File]::ReadAllBytes($f.FullName))) "$rel 跟來源的位元組不一樣"
            $n++
        }
        Assert-True ($n -gt 0) '一份 skill 都沒找到'
    }

    It-Should '工具檔清單只認推得出名字的那幾個 —— .claude/ 底下其他的子代理與 skill 是使用者的' {
        $root = New-CcTarget 'tool-files'
        try {
            New-CcFile (Join-Path $root '.codex/agents/a.toml') 'name = "a"'
            New-CcFile (Join-Path $root '.agents/skills/s/SKILL.md') 's'
            foreach ($rel in '.claude/agents/a.md', '.claude/agents/mine.md', '.claude/skills/s/SKILL.md', '.claude/skills/mine/SKILL.md', '.claude/settings.json') { New-CcFile (Join-Path $root $rel) 'x' }
            $got = @(Get-ClaudeToolFiles $root | Sort-Object)
            Assert-Equal '.claude/agents/a.md|.claude/skills/s/SKILL.md' ($got -join '|') '把使用者自己的檔算成工具檔 —— 下一次升級會比對、備份、甚至刪掉它們'
        } finally { Remove-Item $CcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should 'matcher 的判法跟 Claude Code 一樣：純名稱清單是完全相同，其他是不錨定的正則' {
        Assert-True (Test-ClaudeMatcher 'Agent|Task|SendMessage' 'SendMessage')
        Assert-True (-not (Test-ClaudeMatcher 'Agent|Task' 'TaskCreate')) '名稱清單不該做前綴比對'
        Assert-True (-not (Test-ClaudeMatcher 'Edit|Write' 'NotebookEdit'))
        Assert-True (Test-ClaudeMatcher 'Edit.*' 'NotebookEdit') '正則是不錨定的（文件的例子）'
        Assert-True (-not (Test-ClaudeMatcher '^Edit$' 'NotebookEdit'))
    }
}

Describe-Suite 'claude-code / install 與 update 只動這套的那一段' {

    It-Should '空專案：產生的檔、CLAUDE.md 的那一段、.claude/settings.json 的四支 hook 都裝好，agent-lint 整份通過' {
        $rel = New-CcRelease; $t = New-CcTarget
        try {
            $j = Invoke-CcSdlc $rel install @{ Source = $rel; Target = $t }
            Assert-Equal 0 $j.exit "warnings: $($j.warnings -join ' | ')"
            Assert-Equal 'created' $j.data.claude.claudeMd
            Assert-Equal 'created' $j.data.claude.settings
            Assert-Equal "$(Get-ClaudeBlock)`n" ([IO.File]::ReadAllText((Join-Path $t 'CLAUDE.md')))
            foreach ($rel2 in '.claude/agents/implementer.md', '.claude/agents/reviewer.md', '.claude/agents/sa-analyst.md', '.claude/skills/system-design/SKILL.md') {
                Assert-True (Test-Path (Join-Path $t $rel2)) "$rel2 沒裝"
            }
            $s = Get-CcSettings $t
            Assert-Equal 4 (Get-CcOwnHooks $s).Count
            Assert-True (@($s.permissions.allow) -contains 'PowerShell(pwsh -NoProfile -File .codex/scripts/delivery-check.ps1*)') '唯讀腳本沒有免確認'
            $bl = Get-Content (Join-Path $t 'bdd-docs/.sdlc/installed-manifest.json') -Raw | ConvertFrom-Json
            Assert-True ([bool]$bl.files.PSObject.Properties['.claude/agents/implementer.md']) '產生的檔沒進基準線 —— 下一次升級分不出是不是使用者改的'
            Assert-True ($j.data.lint.passed) "裝好的專案 agent-lint 不過：$(@($j.data.lint.violations | ForEach-Object { $_.rule }) -join ', ')"
        } finally { Remove-Item $CcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '已經有 CLAUDE.md 與 .claude/settings.json：他的內容、hook 與 permissions 一個字不動，只接上這套的' {
        $rel = New-CcRelease; $t = New-CcTarget
        try {
            New-CcFile (Join-Path $t 'CLAUDE.md') "# 我們的規則`r`n`r`n- 一律用 pnpm`r`n"
            New-CcFile (Join-Path $t '.claude/settings.json') '{ "model": "opus", "permissions": { "allow": ["Bash(pnpm test)"] }, "hooks": { "PreToolUse": [ { "matcher": "Bash", "hooks": [ { "type": "command", "command": "echo mine" } ] } ] } }'
            $j = Invoke-CcSdlc $rel install @{ Source = $rel; Target = $t }
            Assert-Equal 'appended' $j.data.claude.claudeMd
            $md = [IO.File]::ReadAllText((Join-Path $t 'CLAUDE.md'))
            Assert-True ($md.StartsWith("# 我們的規則`r`n`r`n- 一律用 pnpm`r`n")) "他的內容被改了：$md"
            Assert-True ($md.Contains((Get-ClaudeBlock "`r`n"))) '區塊沒有照原檔的換行（CRLF）接上'
            $s = Get-CcSettings $t
            Assert-Equal 'opus' $s.model
            Assert-True (@($s.permissions.allow) -contains 'Bash(pnpm test)') '他的 permissions 不見了'
            Assert-True (@($s.hooks.PreToolUse | ForEach-Object { @($_.hooks) } | Where-Object { $_.command -eq 'echo mine' }).Count -eq 1) '他的 hook 不見了'
            Assert-Equal 4 (Get-CcOwnHooks $s).Count
        } finally { Remove-Item $CcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '他自己有一個叫 reviewer 的子代理 → 不覆蓋、不進基準線，講出來；agent-lint 也報（Claude Code 會用他的那一份）' {
        $rel = New-CcRelease; $t = New-CcTarget
        try {
            New-CcFile (Join-Path $t '.claude/agents/reviewer.md') "---`nname: reviewer`ndescription: 我們自己的 code review`n---`n看 PR。`n"
            $j = Invoke-CcSdlc $rel install @{ Source = $rel; Target = $t }
            Assert-Match '我們自己的 code review' ([IO.File]::ReadAllText((Join-Path $t '.claude/agents/reviewer.md'))) '使用者自己的子代理被蓋掉了'
            Assert-True (@($j.data.claude.conflicts) -contains '.claude/agents/reviewer.md') 'data.claude.conflicts 沒列'
            Assert-Match 'reviewer\.md 是你自己的' ($j.warnings -join "`n")
            $bl = Get-Content (Join-Path $t 'bdd-docs/.sdlc/installed-manifest.json') -Raw | ConvertFrom-Json
            Assert-True (-not $bl.files.PSObject.Properties['.claude/agents/reviewer.md']) '他的檔進了基準線 —— 下一次升級會被當成沒動過的工具檔蓋掉'
            Assert-True (@($j.data.lint.violations | Where-Object { $_.rule -eq 'claude-file-drift' }).Count -ge 1) 'agent-lint 沒報 —— Claude Code 那邊靜默地用了他的 reviewer'
        } finally { Remove-Item $CcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should 'update：這套的 hook 換成新版的、不重複；他的 hook 留著；改過的產生檔先備份再覆蓋；撞名的照樣不碰' {
        $rel = New-CcRelease 'rel-a'; $t = New-CcTarget
        try {
            New-CcFile (Join-Path $t '.claude/agents/reviewer.md') "---`nname: reviewer`n---`n他的`n"
            Invoke-CcSdlc $rel install @{ Source = $rel; Target = $t } | Out-Null
            $s = Get-CcSettings $t
            $s.hooks.PreToolUse += [pscustomobject]@{ matcher = 'Bash'; hooks = @([pscustomobject]@{ type = 'command'; command = 'echo mine' }) }
            [IO.File]::WriteAllText((Join-Path $t '.claude/settings.json'), ($s | ConvertTo-Json -Depth 20), $CcUtf8)
            Add-Content (Join-Path $t '.claude/skills/gherkin-authoring/SKILL.md') "`n我改的一行"
            $rel2 = New-CcRelease 'rel-b' '99.0.0'
            $fragPath = Join-Path $rel2 '.codex/bdd-workflow/claude-settings.json'
            $frag = Get-Content $fragPath -Raw | ConvertFrom-Json
            $frag.hooks.PreToolUse[0].hooks[0].statusMessage = '新版的訊息'
            [IO.File]::WriteAllText($fragPath, ($frag | ConvertTo-Json -Depth 20), $CcUtf8)
            $j = Invoke-CcSdlc $rel2 update @{ Source = $rel2; Target = $t; Yes = $true }
            Assert-Equal 'applied' $j.data.result "warnings: $($j.warnings -join ' | ')"
            $s = Get-CcSettings $t
            $own = Get-CcOwnHooks $s
            Assert-Equal 4 $own.Count '這套的 hook 重複了（或少了）'
            Assert-Equal '新版的訊息' (@($own | Where-Object { $_.command -match 'handoff-lint' })[0].statusMessage)
            Assert-True (@($s.hooks.PreToolUse | ForEach-Object { @($_.hooks) } | Where-Object { $_.command -eq 'echo mine' }).Count -eq 1) '他的 hook 不見了'
            Assert-True (@($j.data.modified) -contains '.claude/skills/gherkin-authoring/SKILL.md') '改過的產生檔沒被認出來'
            Assert-True (Test-Path (Join-Path $t "$($j.data.backup)/.claude/skills/gherkin-authoring/SKILL.md")) '改過的產生檔沒有先備份'
            Assert-Match '他的' ([IO.File]::ReadAllText((Join-Path $t '.claude/agents/reviewer.md'))) '升級蓋掉了他自己的子代理'
            Assert-Equal 'unchanged' $j.data.claude.claudeMd
        } finally { Remove-Item $CcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should 'update -Preview：列出 Claude Code 那半要做什麼，一個位元組都不寫' {
        $rel = New-CcRelease; $t = New-CcTarget
        try {
            Invoke-CcSdlc $rel install @{ Source = $rel; Target = $t } | Out-Null
            New-CcFile (Join-Path $t 'CLAUDE.md') "# 我們的規則`n"
            Remove-Item (Join-Path $t '.claude/settings.json')
            $before = Get-ChildItem $t -Recurse -File | ForEach-Object { "$($_.FullName)|$($_.Length)|$($_.LastWriteTimeUtc.Ticks)" }
            $j = Invoke-CcSdlc $rel update @{ Source = $rel; Target = $t; Preview = $true }
            Assert-Equal 'preview' $j.data.result
            Assert-Equal 'appended' $j.data.claude.claudeMd
            Assert-Equal 'created' $j.data.claude.settings
            $after = Get-ChildItem $t -Recurse -File | ForEach-Object { "$($_.FullName)|$($_.Length)|$($_.LastWriteTimeUtc.Ticks)" }
            Assert-Equal ($before -join "`n") ($after -join "`n") '-Preview 寫了檔'
        } finally { Remove-Item $CcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '.claude/settings.json 有註解 → 不改（整份改寫會吃掉註解），講出來要手動併' {
        $rel = New-CcRelease; $t = New-CcTarget
        try {
            $raw = "{`n  // 我們的設定`n  `"model`": `"opus`"`n}`n"
            New-CcFile (Join-Path $t '.claude/settings.json') $raw
            $j = Invoke-CcSdlc $rel install @{ Source = $rel; Target = $t }
            Assert-Equal 'has-comments' $j.data.claude.settings
            Assert-Equal $raw ([IO.File]::ReadAllText((Join-Path $t '.claude/settings.json')))
            Assert-Match 'claude-settings\.json' ($j.warnings -join "`n") '沒說要照哪一份手動併'
        } finally { Remove-Item $CcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '同一份發佈物再 update 一次 → 已經是最新（Claude Code 那半也沒有事要做）' {
        $rel = New-CcRelease; $t = New-CcTarget
        try {
            Invoke-CcSdlc $rel install @{ Source = $rel; Target = $t } | Out-Null
            $j = Invoke-CcSdlc $rel update @{ Source = $rel; Target = $t; Yes = $true }
            Assert-Equal 'up-to-date' $j.data.result "Claude Code 那半每次都以為有事要做：$($j.data.claude | ConvertTo-Json -Compress)"
        } finally { Remove-Item $CcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '改了 toml、拿掉 CLAUDE.md 那一段、少了一支 hook → agent-lint 報；apply 補回來之後通過' {
        $rel = New-CcRelease; $t = New-CcTarget
        try {
            Invoke-CcSdlc $rel install @{ Source = $rel; Target = $t } | Out-Null
            $toml = Join-Path $t '.codex/agents/implementer.toml'
            [IO.File]::WriteAllText($toml, ([IO.File]::ReadAllText($toml).Replace('# Implementer', "# Implementer`n`n我們團隊加的一條規則。")), $CcUtf8)
            New-CcFile (Join-Path $t 'CLAUDE.md') "# 我們的規則`n"
            $s = Get-CcSettings $t
            $s.hooks.PostToolUse = @($s.hooks.PostToolUse | Where-Object { -not (@($_.hooks) | Where-Object { $_.command -match 'build-check' }) })
            [IO.File]::WriteAllText((Join-Path $t '.claude/settings.json'), ($s | ConvertTo-Json -Depth 20), $CcUtf8)
            $r = Invoke-CcLint $t
            Assert-Equal 2 $r.exit
            foreach ($rule in 'claude-file-drift', 'claude-md-block-missing', 'claude-hooks-missing') { Assert-Match $rule $r.stderr "agent-lint 沒報 $rule" }
            $j = Invoke-CcSdlc (Join-Path $t '.') apply @{ Target = $t }
            Assert-True (@($j.data.claude.regenerated) -contains '.claude/agents/implementer.md') 'apply 沒有照 toml 重新產生'
            Assert-Match '我們團隊加的一條規則' ([IO.File]::ReadAllText((Join-Path $t '.claude/agents/implementer.md')))
            Assert-True ([IO.File]::ReadAllText((Join-Path $t 'CLAUDE.md')).StartsWith("# 我們的規則`n")) 'apply 改到了他的內容'
            $r = Invoke-CcLint $t
            Assert-Equal 0 $r.exit "apply 之後 agent-lint 還是紅：$($r.stderr)"
        } finally { Remove-Item $CcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should 'install -Adopt：.claude/ 底下只接管跟產生器算出來一樣的檔，他自己的 reviewer 不記進基準線' {
        # 手動安裝（把發佈物整份複製過來）之後再接管：照抄來的那幾個是這套的，他自己改成自己版本的 reviewer 不是。
        $rel = New-CcRelease; $t = New-CcTarget
        try {
            foreach ($d in '.codex', '.agents', '.claude') { Copy-Item (Join-Path $rel $d) (Join-Path $t $d) -Recurse -Force }
            Copy-Item (Join-Path $rel 'AGENTS.md') $t
            New-CcFile (Join-Path $t '.claude/agents/reviewer.md') "---`nname: reviewer`n---`n他的`n"
            $j = Invoke-CcSdlc $rel install @{ Source = $rel; Target = $t; Adopt = $true }
            Assert-Equal 'adopt' $j.data.mode
            $bl = Get-Content (Join-Path $t 'bdd-docs/.sdlc/installed-manifest.json') -Raw | ConvertFrom-Json
            Assert-True ([bool]$bl.files.PSObject.Properties['.claude/agents/implementer.md']) '照抄來的產生檔沒被接管'
            Assert-True (-not $bl.files.PSObject.Properties['.claude/agents/reviewer.md']) '他自己的 reviewer 被記成這套的 —— 下一次升級會被當成沒動過的工具檔蓋掉'
        } finally { Remove-Item $CcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should 'CLAUDE.md 是連結（hard link／symlink）→ 不寫（會改到它指向的檔），講出來' {
        $rel = New-CcRelease; $t = New-CcTarget
        try {
            New-CcFile (Join-Path $t 'docs/team-rules.md') "# 團隊規則`n"
            New-Item -ItemType HardLink -Path (Join-Path $t 'CLAUDE.md') -Target (Join-Path $t 'docs/team-rules.md') | Out-Null
            $j = Invoke-CcSdlc $rel install @{ Source = $rel; Target = $t }
            Assert-Equal 'linked' $j.data.claude.claudeMd
            Assert-Equal "# 團隊規則`n" ([IO.File]::ReadAllText((Join-Path $t 'docs/team-rules.md'))) '透過連結改到了它指向的檔'
            Assert-Match 'CLAUDE\.md 是連結' ($j.warnings -join "`n")
        } finally { Remove-Item $CcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '只有 Codex 的那一份（zip）裝進空專案 → CLAUDE.md 與 .claude/ 一個都不碰，跟以前一樣' {
        # 只匯入、卻沒有子代理與 skills 的 Claude Code 那半是壞的；沒人用 Claude Code 的團隊也不該多出這兩個東西。
        $rel = New-CcRelease -CodexOnly; $t = New-CcTarget
        try {
            $j = Invoke-CcSdlc $rel install @{ Source = $rel; Target = $t }
            Assert-Equal 0 $j.exit "warnings: $($j.warnings -join ' | ')"
            Assert-True ($null -eq $j.data.claude) "只有 Codex 的那一份動了 Claude Code 那半：$($j.data.claude | ConvertTo-Json -Compress)"
            Assert-True (-not (Test-Path (Join-Path $t 'CLAUDE.md'))) '建了 CLAUDE.md'
            Assert-True (-not (Test-Path (Join-Path $t '.claude'))) '建了 .claude/'
        } finally { Remove-Item $CcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '裝過 Claude Code 那半的專案拿只有 Codex 的那一份升級 → 擋下（needs-claude-release），一個檔都不刪' {
        # 照做的話 .claude/ 底下這套的檔在基準線裡、不在新的發佈物裡 —— 被當成「這一版刪掉的檔」刪掉，Codex 那邊卻一切正常。
        $rel = New-CcRelease 'rel-a'; $t = New-CcTarget
        try {
            Invoke-CcSdlc $rel install @{ Source = $rel; Target = $t } | Out-Null
            $rel2 = New-CcRelease 'rel-b' '99.0.0' -CodexOnly
            $snap = { Get-ChildItem $t -Recurse -File -Force | ForEach-Object { "$($_.FullName)|$($_.Length)|$($_.LastWriteTimeUtc.Ticks)" } }
            $before = & $snap
            foreach ($extra in @(@{ Preview = $true }, @{ Yes = $true })) {
                $p = @{ Source = $rel2; Target = $t }; foreach ($k in $extra.Keys) { $p[$k] = $extra[$k] }
                $j = Invoke-CcSdlc $rel2 update $p
                Assert-Equal 2 $j.exit "$($extra.Keys) 沒有擋下來"
                Assert-Equal 'needs-claude-release' $j.data.error
                Assert-Match '-claude\.zip' ($j.warnings -join "`n") '沒說要改用哪一份'
            }
            Assert-Equal ($before -join "`n") ((& $snap) -join "`n") '擋下來之前已經動了檔'
        } finally { Remove-Item $CcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '只用 Codex 的專案改用含 Claude Code 的那一份升級 → 補上 Claude Code 那半' {
        $rel = New-CcRelease 'rel-a' -CodexOnly; $t = New-CcTarget
        try {
            Invoke-CcSdlc $rel install @{ Source = $rel; Target = $t } | Out-Null
            $rel2 = New-CcRelease 'rel-b' '99.0.0'
            $j = Invoke-CcSdlc $rel2 update @{ Source = $rel2; Target = $t; Yes = $true }
            Assert-Equal 'applied' $j.data.result "warnings: $($j.warnings -join ' | ')"
            Assert-Equal 'created' $j.data.claude.claudeMd
            Assert-True (@($j.data.added) -contains '.claude/agents/implementer.md') '產生的子代理沒有被當成新增的檔裝進來'
            Assert-True ($j.data.lint.passed) "補上之後 agent-lint 不過：$(@($j.data.lint.violations | ForEach-Object { $_.rule }) -join ', ')"
        } finally { Remove-Item $CcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '目標是這套工作流自己的原始碼 repo → install、install -Adopt、update 都拒絕，一個檔都不寫' {
        # 裝進去會在維護者的 CLAUDE.md 加區塊、在 .claude/settings.json 併 hooks，並把 .codex/ 的原始碼換成發佈物那一份。
        $rel = New-CcRelease; $t = New-CcTarget
        try {
            New-CcFile (Join-Path $t 'vscode-extension/package.json') '{ "name": "codex-sdlc", "version": "5.1.0" }'
            New-CcFile (Join-Path $t 'CLAUDE.md') "# 維護者的 CLAUDE.md`n"
            New-CcFile (Join-Path $t '.claude/settings.json') '{ "permissions": { "allow": [] } }'
            New-CcFile (Join-Path $t 'sdlc.config.json') '{ "agents": {} }'
            foreach ($d in '.codex', '.agents') { Copy-Item (Join-Path $rel $d) (Join-Path $t $d) -Recurse -Force }
            Copy-Item (Join-Path $rel 'AGENTS.md') $t
            $snap = { Get-ChildItem $t -Recurse -File -Force | ForEach-Object { "$($_.FullName)|$($_.Length)|$($_.LastWriteTimeUtc.Ticks)" } }
            $before = & $snap
            foreach ($case in @(@{ cmd = 'install'; p = @{} }, @{ cmd = 'install'; p = @{ Adopt = $true } }, @{ cmd = 'update'; p = @{ Yes = $true } })) {
                $p = @{ Source = $rel; Target = $t }; foreach ($k in $case.p.Keys) { $p[$k] = $case.p[$k] }
                $j = Invoke-CcSdlc $rel $case.cmd $p
                Assert-Equal 2 $j.exit "$($case.cmd) $($case.p.Keys -join ' ') 沒有擋下來"
                Assert-Equal 'source-repo' $j.data.error
            }
            Assert-Equal (($before) -join "`n") ((& $snap) -join "`n") '擋下來之前已經寫了檔'
        } finally { Remove-Item $CcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '別的 extension 專案（vscode-extension/package.json 的 name 不是 codex-sdlc）→ 照常裝（對照組）' {
        $rel = New-CcRelease; $t = New-CcTarget
        try {
            New-CcFile (Join-Path $t 'vscode-extension/package.json') '{ "name": "acme-tools" }'
            $j = Invoke-CcSdlc $rel install @{ Source = $rel; Target = $t }
            Assert-True ($j.data.error -ne 'source-repo') '把一般的專案當成這套的原始碼 repo 擋下了'
            Assert-Equal 'created' $j.data.claude.claudeMd
        } finally { Remove-Item $CcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '沒有基準線的資料夾（例如這個 repo 自己）跑 apply → CLAUDE.md 與 .claude/ 一個都不碰' {
        $rel = New-CcRelease
        try {
            New-CcFile (Join-Path $rel 'CLAUDE.md') "# 維護者的 CLAUDE.md`n"
            New-CcFile (Join-Path $rel '.claude/settings.json') '{ "permissions": { "allow": [] } }'
            Remove-Item (Join-Path $rel '.claude/agents') -Recurse -Force
            $j = Invoke-CcSdlc $rel apply @{ Target = $rel }
            Assert-Equal "# 維護者的 CLAUDE.md`n" ([IO.File]::ReadAllText((Join-Path $rel 'CLAUDE.md'))) 'apply 改了維護者的 CLAUDE.md'
            Assert-Equal '{ "permissions": { "allow": [] } }' ([IO.File]::ReadAllText((Join-Path $rel '.claude/settings.json'))) 'apply 改了維護者的 .claude/settings.json'
            Assert-True (-not (Test-Path (Join-Path $rel '.claude/agents'))) 'apply 在維護者的 .claude/ 裡產生了子代理'
        } finally { Remove-Item $CcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }
}
