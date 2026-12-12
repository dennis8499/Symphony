# test-pack.ps1
# pack 是出貨前最後一道閘。這裡只驗「出貨前就該擋、而且是靜默的」那幾件；整條打包流程（lint、測試、vsix）
# 由維護者每次發版實際跑過。
#
#   版本檔的 source 寫法認不得 → install 把它寫進每個消費端的 update.source，check-update 永遠查不到 ——
#                                 畫面上一切正常，只是再也沒有人告訴他們有新版

$PackRoot = Join-Path ([IO.Path]::GetTempPath()) 'codex-sdlc-pack-tests'

# 一份只夠走到 source 檢查的 repo：版本檔＋真的 schema（pack 拿 schema 的 pattern 驗，跟 set 同一條）。
# 後面的 agent-lint 一定紅（什麼都沒有）—— 這裡只看 source 那一句有沒有出現。
function Invoke-PackWithSource([string]$source, [hashtable]$Extra = @{ SkipExtension = $true }) {
    Remove-Item $PackRoot -Recurse -Force -ErrorAction SilentlyContinue
    $bdd = Join-Path $PackRoot '.codex/bdd-workflow'
    New-Item -ItemType Directory -Path $bdd -Force | Out-Null
    [IO.File]::WriteAllText((Join-Path $bdd 'bdd-workflow-version.json'),
        "{ `"contract-version`": `"9.9.0`", `"source`": `"$source`" }", [Text.UTF8Encoding]::new($false))
    Copy-Item '.codex/bdd-workflow/sdlc.config.schema.json' (Join-Path $bdd 'sdlc.config.schema.json')
    $params = @{ Root = $PackRoot; OutDir = (Join-Path $PackRoot 'dist'); SkipTests = $true }
    foreach ($k in $Extra.Keys) { $params[$k] = $Extra[$k] }
    return Invoke-Script '.codex/scripts/pack.ps1' -Params $params
}

Describe-Suite 'pack / 出貨前擋下靜默的失效' {

    It-Should '版本檔的 source 是沒標明哪一家的自架網址 → 不出貨，並說要怎麼寫' {
        try {
            $r = Invoke-PackWithSource 'https://git.acme.local/team/codex-sdlc'
            Assert-Equal 2 $r.exit
            Assert-Match '寫法認不得' $r.stderr
            Assert-Match 'gitea:https://' $r.stderr '只說認不得，沒說要怎麼寫'
        } finally { Remove-Item $PackRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '認得的寫法（gitea:、gitlab.com、github.com）→ 這一關放行（對照組）' {
        try {
            foreach ($ok in @('gitea:https://git.acme.local/team/codex-sdlc', 'https://gitlab.com/acme/tools/codex-sdlc', 'https://github.com/acme/codex-sdlc')) {
                $r = Invoke-PackWithSource $ok
                Assert-True ($r.stderr -notmatch '寫法認不得') "$ok 被當成認不得：$($r.stderr)"
            }
        } finally { Remove-Item $PackRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

# -NpmRegistry 的參數錯誤要在 lint、測試、vsix 之前就擋 —— 等完整套建置才說「網址打錯」是白等。
# 這份 repo 的 agent-lint 一定紅，所以只要看到的是 -NpmRegistry 那一句、而不是 agent-lint，就代表擋在前面了。
Describe-Suite 'pack / -NpmRegistry 參數先驗' {

    It-Should '沒加 -WithExtension（5.1.0 起預設不產生 vsix），或跟 -SkipExtension 一起給 → 先擋（沒有 vsix 可包）' {
        try {
            foreach ($extra in @(@{ NpmRegistry = 'https://nexus.acme.local/repository/npm-hosted/' },
                                 @{ WithExtension = $true; SkipExtension = $true; NpmRegistry = 'https://nexus.acme.local/repository/npm-hosted/' })) {
                $r = Invoke-PackWithSource 'https://github.com/acme/codex-sdlc' $extra
                Assert-Equal 2 $r.exit
                Assert-Match '要加 -WithExtension' $r.stderr
                Assert-True ($r.stderr -notmatch 'agent-lint') '應該在 agent-lint 之前就擋下'
            }
        } finally { Remove-Item $PackRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '-VsixInZip 沒加 -WithExtension → 先擋（不然 zip 裡靜默地少了 editor/）' {
        try {
            $r = Invoke-PackWithSource 'https://github.com/acme/codex-sdlc' @{ VsixInZip = $true }
            Assert-Equal 2 $r.exit
            Assert-Match '-VsixInZip.*要加 -WithExtension' $r.stderr
            Assert-True ($r.stderr -notmatch 'agent-lint') '應該在 agent-lint 之前就擋下'
        } finally { Remove-Item $PackRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should 'repo 沒有 vscode-extension/ → 先擋' {
        try {
            $r = Invoke-PackWithSource 'https://github.com/acme/codex-sdlc' @{ WithExtension = $true; NpmRegistry = 'https://nexus.acme.local/repository/npm-hosted/' }
            Assert-Equal 2 $r.exit
            Assert-Match '沒有 vscode-extension/' $r.stderr
        } finally { Remove-Item $PackRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '不是 http(s) 網址 → 先擋，並舉例要怎麼寫' {
        try {
            # 先讓 helper 建好 repo（它會清掉 PackRoot），再補一個 vscode-extension/ 讓前一關放行
            Invoke-PackWithSource 'https://github.com/acme/codex-sdlc' | Out-Null
            New-Item -ItemType Directory -Path (Join-Path $PackRoot 'vscode-extension') -Force | Out-Null
            [IO.File]::WriteAllText((Join-Path $PackRoot 'vscode-extension/package.json'), '{}')
            $r = Invoke-Script '.codex/scripts/pack.ps1' -Params @{ Root = $PackRoot; OutDir = (Join-Path $PackRoot 'dist'); SkipTests = $true; WithExtension = $true; NpmRegistry = 'nexus.acme.local/npm-hosted' }
            Assert-Equal 2 $r.exit
            Assert-Match '要是 registry 的網址' $r.stderr
            Assert-Match 'https://' $r.stderr '只說不對，沒舉例'
        } finally { Remove-Item $PackRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

# 5.1.0 起出兩份 zip：只有 Codex 的那一份照原本的方式（一個 .claude/ 的檔都沒有），含 Claude Code 的那一份另外打（檔名多 -claude）。
# 整條打包實際跑一次（不跑 fixture 測試、這份複本沒有 vscode-extension/）：用的是這個 repo 的工具檔，驗的是真的會出貨的那兩份。
Describe-Suite 'pack / 兩份 zip：只有 Codex 的照原本的方式，含 Claude Code 的另外打' {

    function Read-ZipEntry($z, [string]$name) {
        $e = $z.Entries | Where-Object { ($_.FullName -replace '\\', '/') -eq $name } | Select-Object -First 1
        if (-not $e) { return $null }
        $rd = [IO.StreamReader]::new($e.Open(), [Text.UTF8Encoding]::new($false))
        try { return $rd.ReadToEnd() } finally { $rd.Dispose() }
    }

    It-Should 'codex-sdlc-{版本}.zip 沒有 .claude/；-claude.zip 有三個子代理與 skills、manifest 也列了；預設不產生 vsix；原始的資料夾一個檔都沒多' {
        $root = Join-Path $PackRoot 'repo'
        Remove-Item $PackRoot -Recurse -Force -ErrorAction SilentlyContinue
        New-Item -ItemType Directory -Path $root -Force | Out-Null
        foreach ($d in '.codex', '.agents', 'guidelines') { Copy-Item (Join-Path (Get-Location) $d) (Join-Path $root $d) -Recurse -Force }
        Copy-Item (Join-Path (Get-Location) 'AGENTS.md') $root
        Remove-Item (Join-Path $root '.codex/scripts/tests') -Recurse -Force -ErrorAction SilentlyContinue
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        try {
            $r = Invoke-Script '.codex/scripts/pack.ps1' -Params @{ Root = $root; OutDir = (Join-Path $PackRoot 'dist'); SkipTests = $true; Json = $true }
            Assert-Equal 0 $r.exit "stderr: $($r.stderr)"
            $j = $r.stdout.Trim() | ConvertFrom-Json
            Assert-True ($null -eq $j.vsix) '預設產生了 vsix'
            Assert-Equal 'codex-sdlc' ([IO.Path]::GetFileName($j.zip) -replace '-\d+\.\d+\.\d+\.zip$', '')
            Assert-Match '-claude\.zip$' ([string]$j.claude_zip)

            $z = [IO.Compression.ZipFile]::OpenRead($j.zip)
            try {
                $names = @($z.Entries | ForEach-Object { $_.FullName -replace '\\', '/' })
                Assert-Equal 0 @($names | Where-Object { $_ -like '.claude/*' -and -not $_.EndsWith('/') }).Count "只有 Codex 的那一份帶了 .claude/：$(@($names | Where-Object { $_ -like '.claude/*' }) -join ', ')"
                Assert-True ($names -contains '.codex/agents/implementer.toml') 'zip 裡沒有工具檔'
                $m = (Read-ZipEntry $z '.codex/bdd-workflow/manifest.json') | ConvertFrom-Json
                Assert-Equal 0 @($m.files.PSObject.Properties.Name | Where-Object { $_ -like '.claude/*' }).Count 'manifest 列了 .claude/ 的檔'
                Assert-Equal $j.file_count $m.file_count
            } finally { $z.Dispose() }

            $z = [IO.Compression.ZipFile]::OpenRead($j.claude_zip)
            try {
                $names = @($z.Entries | ForEach-Object { $_.FullName -replace '\\', '/' })
                foreach ($want in '.claude/agents/implementer.md', '.claude/agents/reviewer.md', '.claude/agents/sa-analyst.md', '.claude/skills/system-design/SKILL.md', '.codex/agents/implementer.toml') {
                    Assert-True ($names -contains $want) "-claude.zip 裡沒有 $want"
                }
                $m = (Read-ZipEntry $z '.codex/bdd-workflow/manifest.json') | ConvertFrom-Json
                $claudeInManifest = @($m.files.PSObject.Properties.Name | Where-Object { $_ -like '.claude/*' })
                Assert-True ($claudeInManifest -contains '.claude/agents/implementer.md') 'manifest 沒列產生的子代理 —— 升級分不出它是不是這套的'
                Assert-Equal ($j.file_count + $claudeInManifest.Count) $j.claude_file_count
                $toml = Read-ZipEntry $z '.codex/agents/implementer.toml'
                $body = [regex]::Match($toml, "(?ms)^developer_instructions\s*=\s*'''\r?\n(.*?)'''").Groups[1].Value
                Assert-True ((Read-ZipEntry $z '.claude/agents/implementer.md').EndsWith($body)) '產生的子代理本文跟 toml 不一樣'
            } finally { $z.Dispose() }

            Assert-True (-not (Test-Path (Join-Path $root '.claude'))) 'pack 在原始的資料夾裡產生了 .claude/'
        } finally { Remove-Item $PackRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }
}
