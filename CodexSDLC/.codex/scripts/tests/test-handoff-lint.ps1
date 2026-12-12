# test-handoff-lint.ps1
# handoff-lint 是整套流程唯一不依賴模型自律的強制層。它的失效是雙向的：
#   - 假阻斷：payload 抽取錯誤 → 每次 spawn 都被 missing-mode 擋死 → 流程完全跑不動
#   - 假放行：規則沒命中 → 上限與禁用 payload 靜默失效
# 這兩種都不會有人回報，所以必須有測試。

$Script = '.codex/scripts/handoff-lint.ps1'

# 一份合法的最小 handoff（分析階段，不需要 spec.md）。
$ValidAnalyze = @'
## constraints
- 只傳 path 與 <=300 字摘要，不貼全文

## meta
- feature-id: order-cancel
- mode: analyze

## summary
需求已定案：已出貨的訂單不可取消。請查現況並給 2-4 個技術做法。
'@

# 交付階段的 handoff —— 必須錨定 spec.md。
$ValidBuild = @'
## meta
- feature-id: order-cancel
- mode: build

## target
- spec: bdd-docs/order-cancel/spec.md

## summary
依 spec.md 的驗收條件實作。
'@

function New-Payload {
    param([string]$Prompt, [string]$Shape = 'nested')
    switch ($Shape) {
        'flat'     { return (@{ prompt = $Prompt } | ConvertTo-Json -Depth 4 -Compress) }
        'nested'   { return (@{ tool_name = 'agent'; tool_input = @{ prompt = $Prompt } } | ConvertTo-Json -Depth 4 -Compress) }
        'deep'     { return (@{ hook = @{ event = 'PreToolUse'; call = @{ tool_input = @{ subagent_type = 'implementer'; prompt = $Prompt } } } } | ConvertTo-Json -Depth 6 -Compress) }
        'withdesc' { return (@{ tool_input = @{ description = 'spawn implementer'; prompt = $Prompt } } | ConvertTo-Json -Depth 4 -Compress) }
        'raw'      { return $Prompt }
    }
}

Describe-Suite 'handoff-lint / payload 形狀' {

    # 這是本檔存在的首要理由。舊版用 regex 撈 "prompt" 欄位、撈不到就把整包 JSON
    # 當 prompt —— 那時所有 `(?m)^\s*mode:` 行首正則都落空，於是「完全合法的 handoff」
    # 會被判成缺欄位，spawn 被永久擋死。
    foreach ($shape in @('flat', 'nested', 'deep', 'withdesc', 'raw')) {
        It-Should "合法 handoff 在 $shape 形狀下通過" {
            $r = Invoke-Script $Script -Stdin (New-Payload -Prompt $ValidAnalyze -Shape $shape)
            Assert-Equal 0 $r.exit "stderr: $($r.stderr)"
        }
    }

    It-Should '巢狀 payload 量到的是 prompt 長度，不是整包 JSON 長度' {
        # 整包 JSON 比 prompt 長；若抽取錯誤，長度檢查會量到整包。
        # 這裡用一個「prompt 剛好合法、但整包超過 1200」的 payload 來分辨兩者。
        $filler = 'x' * 1200
        $payload = @{
            tool_name = 'agent'
            tool_input = @{ prompt = $ValidAnalyze }
            unrelated_metadata = $filler
        } | ConvertTo-Json -Depth 4 -Compress
        Assert-True ($payload.Length -gt 1200) '前提：整包 payload 必須超過上限才驗得出差異'
        $r = Invoke-Script $Script -Stdin $payload
        Assert-Equal 0 $r.exit "抽到整包 JSON 才會失敗；stderr: $($r.stderr)"
    }

    It-Should 'JSON 轉義的換行被還原（否則行首正則全部落空）' {
        $payload = '{"tool_input":{"prompt":"## meta\n- feature-id: f1\n- mode: analyze\n"}}'
        $r = Invoke-Script $Script -Stdin $payload
        Assert-Equal 0 $r.exit "stderr: $($r.stderr)"
    }

    It-Should '空 payload 靜默通過（非 spawn 的工具呼叫不該被擋）' {
        $r = Invoke-Script $Script -Stdin ''
        Assert-Equal 0 $r.exit
    }

    # 欄位名不叫 "prompt" 時 —— 這是唯一能分辨新舊抽取邏輯的案例。
    # 注意本案例的性質：Codex 實際 payload 用哪個欄位名**尚未證實**。
    # 這裡涵蓋的是「萬一不是 prompt」的情形，不是已觀測到的缺陷。
    foreach ($field in @('instructions', 'input', 'arguments')) {
        It-Should "欄位名為 $field 時仍能正確抽取" {
            $payload = @{ tool_input = @{ $field = $ValidAnalyze } } | ConvertTo-Json -Depth 4 -Compress
            $r = Invoke-Script $Script -Stdin $payload
            Assert-Equal 0 $r.exit "stderr: $($r.stderr)"
        }
    }
}

Describe-Suite 'handoff-lint / 必填欄位' {

    It-Should '缺 mode 被阻斷' {
        $p = $ValidAnalyze -replace '(?m)^- mode: analyze\r?\n', ''
        $r = Invoke-Script $Script -Stdin (New-Payload -Prompt $p)
        Assert-Equal 2 $r.exit
        Assert-Match 'missing-mode' $r.stderr
    }

    It-Should '缺 feature-id 被阻斷' {
        # 子代理靠 feature-id 定位 bdd-docs/{feature-id}/ 底下的產物。
        # 缺了它，子代理只能猜路徑 —— 猜錯的症狀是「寫到別的 feature 目錄下」，
        # 而那不會有任何機制發現。
        $p = $ValidAnalyze -replace '(?m)^- feature-id: order-cancel\r?\n', ''
        $r = Invoke-Script $Script -Stdin (New-Payload -Prompt $p)
        Assert-Equal 2 $r.exit
        Assert-Match 'missing-feature-id' $r.stderr
    }

    It-Should '多個 mode 宣告被阻斷' {
        $p = $ValidAnalyze -replace '(?m)^- mode: analyze', "- mode: analyze`n- mode: build"
        $r = Invoke-Script $Script -Stdin (New-Payload -Prompt $p)
        Assert-Equal 2 $r.exit
        Assert-Match 'multiple-modes' $r.stderr
    }

    It-Should 'v4 已移除 tier —— 帶著舊的 tier 欄位仍應通過（不是錯誤，只是多餘）' {
        # 這條的用意是防止「移除檢查」變成「新增反向檢查」。
        # 舊 handoff 混進來時該做的是忽略多餘欄位，不是製造新的阻斷點。
        $p = $ValidAnalyze -replace '(?m)^- mode: analyze', "- mode: analyze`n- tier: t2"
        $r = Invoke-Script $Script -Stdin (New-Payload -Prompt $p)
        Assert-Equal 0 $r.exit "stderr: $($r.stderr)"
    }
}

Describe-Suite 'handoff-lint / 驗收依據與修正輪' {

    It-Should '交付型 mode 通過（有 spec.md）' {
        $r = Invoke-Script $Script -Stdin (New-Payload -Prompt $ValidBuild)
        Assert-Equal 0 $r.exit "stderr: $($r.stderr)"
    }

    It-Should 'mode: survey 不需要 spec.md（需求還很空，還沒有 spec 可帶）' {
        # survey 跑在 ① 起草之前，那時 spec.md 根本還不存在。把它加進交付型 mode 的清單，
        # 需求很空的那條路就在第一次 spawn 被擋死。
        $p = $ValidAnalyze -replace 'mode: analyze', 'mode: survey'
        $r = Invoke-Script $Script -Stdin (New-Payload -Prompt $p)
        Assert-Equal 0 $r.exit "stderr: $($r.stderr)"
    }

    foreach ($m in @('build', 'code')) {
        It-Should "mode: $m 缺 spec.md 被阻斷" {
            # 沒有驗收條件就開工 = 讓子代理猜使用者要什麼。那是最貴的一種返工，
            # 而且症狀出現在最後（reviewer 或使用者才發現做錯方向）。
            $p = ($ValidBuild -replace 'mode: build', "mode: $m") -replace '(?m)^- spec:.*\r?\n', ''
            $r = Invoke-Script $Script -Stdin (New-Payload -Prompt $p)
            Assert-Equal 2 $r.exit
            Assert-Match 'missing-spec-ref' $r.stderr
        }
    }

    # 修正輪的三條都指向一個不存在的設定檔：上限會讀 sdlc.config.json，而維護者本機的 repo 根可能真的有一份。
    $NoConfig = 'hl-no-such-sdlc.config.json'

    It-Should 'mode: fix 缺 round 被阻斷' {
        $p = ($ValidBuild -replace 'mode: build', 'mode: fix')
        $r = Invoke-Script $Script -Stdin (New-Payload -Prompt $p) -Params @{ ConfigFile = $NoConfig }
        Assert-Equal 2 $r.exit
        Assert-Match 'missing-round' $r.stderr
    }

    It-Should 'mode: fix 第 3 輪通過（沒有設定時上限是 3）' {
        $p = ($ValidBuild -replace 'mode: build', "mode: fix`n- round: 3")
        $r = Invoke-Script $Script -Stdin (New-Payload -Prompt $p) -Params @{ ConfigFile = $NoConfig }
        Assert-Equal 0 $r.exit "stderr: $($r.stderr)"
    }

    It-Should 'mode: fix 第 4 輪被阻斷（沒有設定時上限是 3）' {
        # doer↔reviewer 的 ping-pong 沒有自然終點。輪次由 orchestrator 自報，
        # 但機械檢查讓「超過上限的那一輪」變成一個會被擋下的事件，而不是沒人注意到的數字。
        $p = ($ValidBuild -replace 'mode: build', "mode: fix`n- round: 4")
        $r = Invoke-Script $Script -Stdin (New-Payload -Prompt $p) -Params @{ ConfigFile = $NoConfig }
        Assert-Equal 2 $r.exit
        Assert-Match 'review-loop-exceeded' $r.stderr
    }
}

# ---- 修正輪上限可設定（sdlc.config.json 的 review.maxRounds）----
$HlScratch = Join-Path ([IO.Path]::GetTempPath()) 'codex-handoff-lint-rounds'

function New-HlConfig([string]$json) {
    New-Item -ItemType Directory -Path $HlScratch -Force | Out-Null
    $p = Join-Path $HlScratch ("sdlc.config.{0}.json" -f [guid]::NewGuid().ToString('N').Substring(0, 8))
    [IO.File]::WriteAllText($p, $json, [Text.UTF8Encoding]::new($false))
    return $p
}
function New-HlRoundsConfig([string]$maxRoundsLiteral) {
    return New-HlConfig "{ `"agents`": {}, `"review`": { `"maxRounds`": $maxRoundsLiteral } }"
}
function Get-FixHandoff([int]$round) { return ($ValidBuild -replace 'mode: build', "mode: fix`n- round: $round") }
function Invoke-Fix([int]$round, [string]$config, [switch]$Codex, [hashtable]$Extra = @{}) {
    $stdin = if ($Codex) { New-CodexHookPayload -Event 'PreToolUse' -Tool 'spawn_agent' -ToolInput @{ message = (Get-FixHandoff $round) } }
             else { New-Payload -Prompt (Get-FixHandoff $round) }
    $p = @{ ConfigFile = $config }
    foreach ($k in $Extra.Keys) { $p[$k] = $Extra[$k] }
    return Invoke-Script $Script -Stdin $stdin -Params $p
}

Describe-Suite 'handoff-lint / 修正輪上限（sdlc.config.json 的 review.maxRounds）' {

    It-Should 'maxRounds = 5 → 第 5 輪放行、第 6 輪擋，而且訊息帶實際上限' {
        $cfg = New-HlRoundsConfig '5'
        try {
            Assert-Equal 0 (Invoke-Fix 5 $cfg).exit '設了 5 卻擋下第 5 輪 —— 設定沒生效'
            $r = Invoke-Fix 6 $cfg
            Assert-Equal 2 $r.exit
            Assert-Match 'review-loop-exceeded' $r.stderr
            Assert-Match '上限 5' $r.stderr '擋下時沒講實際上限，orchestrator 不知道自己被擋在哪一輪'
        } finally { Remove-Item $HlScratch -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should 'maxRounds = 2 → 第 3 輪就擋' {
        $cfg = New-HlRoundsConfig '2'
        try {
            Assert-Equal 0 (Invoke-Fix 2 $cfg).exit
            Assert-Equal 2 (Invoke-Fix 3 $cfg).exit '設了 2 卻放行第 3 輪'
        } finally { Remove-Item $HlScratch -Recurse -Force -ErrorAction SilentlyContinue }
    }

    foreach ($bad in @('0', '6', '"3"', '2.5', 'true', 'null')) {
        It-Should "寫壞的值（$bad）→ 照預設 3 算、講出來，但不因此擋下合法的修正輪" {
            $cfg = New-HlRoundsConfig $bad
            try {
                $ok = Invoke-Fix 3 $cfg
                Assert-Equal 0 $ok.exit "設定寫壞就擋 spawn —— 擋下的理由跟他要做的事無關；stderr: $($ok.stderr)"
                Assert-Match 'review\.maxRounds' $ok.stderr '值寫壞了卻安靜地退回預設 —— 使用者會以為設定有效'
                Assert-Equal 2 (Invoke-Fix 4 $cfg).exit '值寫壞時沒有退回預設 3（保守的一側）'
            } finally { Remove-Item $HlScratch -Recurse -Force -ErrorAction SilentlyContinue }
        }
    }

    It-Should 'review 不是物件、或設定檔整份壞掉 → 照預設 3 算，而且講出來' {
        foreach ($json in @('{ "review": 5 }', '{ "review": ')) {
            $cfg = New-HlConfig $json
            try {
                $r = Invoke-Fix 3 $cfg
                Assert-Equal 0 $r.exit "json=$json；stderr: $($r.stderr)"
                Assert-Match 'sdlc\.config\.json' $r.stderr "json=$json 壞掉卻沒講"
                Assert-Equal 2 (Invoke-Fix 4 $cfg).exit
            } finally { Remove-Item $HlScratch -Recurse -Force -ErrorAction SilentlyContinue }
        }
    }

    It-Should '沒有 review 這一節 → 預設 3，而且完全安靜（舊的設定檔是合法狀態）' {
        $cfg = New-HlConfig '{ "agents": {} }'
        try {
            $r = Invoke-Fix 3 $cfg
            Assert-Equal 0 $r.exit
            Assert-True ($r.stderr -notmatch 'maxRounds') '沒設的值被當成寫壞'
            Assert-Equal 2 (Invoke-Fix 4 $cfg).exit
        } finally { Remove-Item $HlScratch -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '-MaxReviewRounds 明確給了就蓋過設定檔' {
        $cfg = New-HlRoundsConfig '5'
        try {
            Assert-Equal 2 (Invoke-Fix 3 $cfg -Extra @{ MaxReviewRounds = 2 }).exit
        } finally { Remove-Item $HlScratch -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '-Json 回報實際上限與它從哪來' {
        $cfg = New-HlRoundsConfig '4'
        try {
            $j = (Invoke-Fix 2 $cfg -Extra @{ Json = $true }).stdout | ConvertFrom-Json
            Assert-Equal 4 $j.max_review_rounds
            Assert-Equal 'config' $j.max_review_rounds_source
            Assert-Equal 2 $j.round
        } finally { Remove-Item $HlScratch -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should 'Codex 形狀：放行時用 additionalContext 告訴 orchestrator 第幾輪、上限幾輪' {
        # orchestrator 不讀設定檔。沒有這一行，設成 5 時它照 AGENTS.md 的預設在第 3 輪停下 —— 設定靜默無效。
        $cfg = New-HlRoundsConfig '5'
        try {
            $r = Invoke-Fix 2 $cfg -Codex
            Assert-Equal 0 $r.exit "stderr: $($r.stderr)"
            Assert-True ([bool]$r.stdout.Trim()) '沒有輸出任何 additionalContext —— orchestrator 不會知道上限是 5'
            $ctx = ($r.stdout.Trim() | ConvertFrom-Json).hookSpecificOutput
            Assert-Equal 'PreToolUse' $ctx.hookEventName
            Assert-Match '修正輪 2／上限 5' $ctx.additionalContext
            Assert-True ($ctx.additionalContext -notmatch '最後一輪') '還沒到上限卻說是最後一輪'

            $last = (Invoke-Fix 5 $cfg -Codex).stdout.Trim() | ConvertFrom-Json
            Assert-Match '最後一輪' $last.hookSpecificOutput.additionalContext '到了上限沒有講明還 FAIL 就要停下交回'
        } finally { Remove-Item $HlScratch -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '修正輪與更新通知同時要說 → 只輸出一個 JSON 物件，兩件事都在' {
        # 同一次 hook 輸出兩個 JSON 物件，Codex 會把整段判成 invalid output —— 兩句話一起不見。
        $cfg = New-HlRoundsConfig '3'
        $cur = [string](Get-Content '.codex/bdd-workflow/bdd-workflow-version.json' -Raw -Encoding UTF8 | ConvertFrom-Json).'contract-version'
        New-Item -ItemType Directory -Path 'bdd-docs/.sdlc' -Force | Out-Null
        [IO.File]::WriteAllText((Join-Path (Get-Location) 'bdd-docs/.sdlc/update-cache.json'),
            "{ `"newer`": true, `"latest`": `"99.0.0`", `"installed`": `"$cur`", `"seen`": `"`" }", [Text.UTF8Encoding]::new($false))
        try {
            $r = Invoke-Fix 1 $cfg -Codex
            Assert-Equal 0 $r.exit
            $lines = @($r.stdout -split "`r?`n" | Where-Object { $_.Trim() })
            Assert-Equal 1 $lines.Count "stdout 有 $($lines.Count) 行 —— 必須是恰好一個 JSON 物件"
            $ctx = ($lines[0] | ConvertFrom-Json).hookSpecificOutput.additionalContext
            Assert-Match '修正輪 1／上限 3' $ctx
            Assert-Match '有新版 99\.0\.0' $ctx
        } finally {
            Remove-Item 'bdd-docs/.sdlc' -Recurse -Force -ErrorAction SilentlyContinue
            Remove-Item $HlScratch -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    It-Should '擋下時只叫它停下交回，不叫它去改設定（上限歸使用者決定）' {
        $cfg = New-HlRoundsConfig '2'
        try {
            $r = Invoke-Fix 3 $cfg
            $fix = @($r.stderr -split "`r?`n" | Where-Object { $_ -match '^\s+fix:' })
            Assert-True ($fix.Count -gt 0)
            Assert-True (($fix -join ' ') -notmatch 'sdlc\.config|maxRounds') '擋下的修法在教 orchestrator 去改上限'
            Assert-Match '交回使用者' ($fix -join ' ')
        } finally { Remove-Item $HlScratch -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

Describe-Suite 'handoff-lint ↔ agent-lint：修正輪上限的範圍規則一致' {

    # 範圍規則在兩支腳本各一份（hook 與 lint 都要能獨立跑）。一邊改了另一邊沒跟上的症狀：
    # agent-lint 說合法、hook 卻照預設 3 算 —— doctor 綠燈，設定照樣沒生效。
    foreach ($literal in @('1', '3', '5', '0', '6', '-1', '"3"', '2.5', 'true', 'null')) {
        It-Should "review.maxRounds = $literal：hook 有沒有採用它，跟 lint 說它合不合法，必須一致" {
            $cfg = New-HlRoundsConfig $literal
            try {
                $hook = (Invoke-Fix 1 $cfg -Extra @{ Json = $true }).stdout | ConvertFrom-Json
                $lint = (Invoke-Script '.codex/scripts/agent-lint.ps1' -Params @{ ConfigFile = $cfg; Json = $true }).stdout | ConvertFrom-Json
                $lintSaysInvalid = @($lint.violations | Where-Object { $_.rule -like 'review-*' }).Count -gt 0
                $hookUsedIt = $hook.max_review_rounds_source -eq 'config'
                Assert-True ($hookUsedIt -ne $lintSaysInvalid) "hook 採用=$hookUsedIt，lint 判不合法=$lintSaysInvalid —— 兩份範圍規則已分岔"
            } finally { Remove-Item $HlScratch -Recurse -Force -ErrorAction SilentlyContinue }
        }
    }
}

Describe-Suite 'handoff-lint / 長度與禁用 payload' {

    It-Should '超過 1200 字元被阻斷' {
        $p = $ValidAnalyze + "`n" + ('說明文字' * 400)
        $r = Invoke-Script $Script -Stdin (New-Payload -Prompt $p)
        Assert-Equal 2 $r.exit
        Assert-Match 'handoff-too-long' $r.stderr
    }

    It-Should '連線字串被阻斷' {
        $p = $ValidAnalyze + "`nServer=tcp:db.contoso.com,1433;Initial Catalog=Orders;"
        $r = Invoke-Script $Script -Stdin (New-Payload -Prompt $p)
        Assert-Equal 2 $r.exit
        Assert-Match 'connection-string' $r.stderr
    }

    It-Should 'secret 字面值被阻斷' {
        $p = $ValidAnalyze + "`napi_key: sk-live-9f8e7d6c5b4a3210"
        $r = Invoke-Script $Script -Stdin (New-Payload -Prompt $p)
        Assert-Equal 2 $r.exit
        Assert-Match 'secret-literal' $r.stderr
    }

    It-Should 'DLP mapping table 被阻斷' {
        $p = $ValidAnalyze + "`n{{CUSTOMER_NAME_01}} => 王小明"
        $r = Invoke-Script $Script -Stdin (New-Payload -Prompt $p)
        Assert-Equal 2 $r.exit
        Assert-Match 'dlp-mapping-table' $r.stderr
    }
}

Describe-Suite 'handoff-lint / send_input（修正輪交回原本那個 implementer）' {

    # Codex 0.162.1 實測：send_input 會觸發 PreToolUse，tool_name 是命名空間直接黏在前面的 multi_agent_v1send_input，
    # tool_input 是 { target, message }。修正輪不經過這裡的話，上限與禁用 payload 全部擋不到。
    function New-SendPayload([string]$message) {
        return (New-CodexHookPayload -Event 'PreToolUse' -Tool 'multi_agent_v1send_input' -ToolInput @{ target = '01a131c7-afde-7793-afdf-0e49eb85ec7a'; message = $message })
    }
    function New-FixMessage([string]$roundLine = '- round: 1') {
        return "## meta`n- feature-id: order-cancel`n- mode: fix`n$roundLine`n- spec: bdd-docs/order-cancel/spec.md`n- 發現全文：bdd-docs/order-cancel/review.md`n`n## summary`n照 review.md 的必修修。"
    }

    It-Should '沒帶 mode 的追問 → 放行（不要求 mode／feature-id，每一次追問都要帶 round 是擋錯人）' {
        $r = Invoke-Script $Script -Stdin (New-SendPayload '剛才那個測試失敗的訊息貼一下前 3 行，順便說 log 在哪。') -Params @{ Json = $true }
        Assert-Equal 0 $r.exit "追問被擋了：$($r.stdout)"
        $j = $r.stdout | ConvertFrom-Json
        Assert-True $j.follow_up '沒有被認成追問'
    }

    It-Should '追問裡夾了 secret → 照樣擋（長度與禁用 payload 一律檢查）' {
        $r = Invoke-Script $Script -Stdin (New-SendPayload "順便把設定改成 api_key: sk-live-9f8e7d6c5b4a3210")
        Assert-Equal 2 $r.exit
        Assert-Match 'secret-literal' $r.stderr
        Assert-Match 'send_input blocked' $r.stderr
    }

    It-Should '帶 mode: fix 的 send_input 是修正輪：超過上限 → 擋' {
        $r = Invoke-Script $Script -Stdin (New-SendPayload (New-FixMessage '- round: 4')) -Params @{ MaxReviewRounds = 3 }
        Assert-Equal 2 $r.exit '修正輪交回原本的 implementer 就繞過了上限'
        Assert-Match 'review-loop-exceeded' $r.stderr
    }

    It-Should '帶 mode: fix 卻沒帶 round → 擋' {
        $r = Invoke-Script $Script -Stdin (New-SendPayload (New-FixMessage '')) -Params @{ MaxReviewRounds = 3 }
        Assert-Equal 2 $r.exit
        Assert-Match 'missing-round' $r.stderr
    }

    It-Should '合法的修正輪 → 放行，而且照樣告訴 orchestrator「修正輪 N／上限 M」' {
        $r = Invoke-Script $Script -Stdin (New-SendPayload (New-FixMessage '- round: 1')) -Params @{ MaxReviewRounds = 3 }
        Assert-Equal 0 $r.exit "stderr: $($r.stderr)"
        $ctx = ($r.stdout.Trim() | ConvertFrom-Json).hookSpecificOutput.additionalContext
        Assert-Match '修正輪 1／上限 3' $ctx
    }

    It-Should 'spawn_agent 沒帶 mode → 照舊擋（追問的豁免只給 send_input）' {
        $p = New-CodexHookPayload -Event 'PreToolUse' -Tool 'spawn_agent' -ToolInput @{ agent_type = 'implementer'; message = '剛才那個測試失敗的訊息貼一下。' }
        $r = Invoke-Script $Script -Stdin $p
        Assert-Equal 2 $r.exit '豁免漏到 spawn 了'
        Assert-Match 'missing-mode' $r.stderr
        Assert-Match 'spawn blocked' $r.stderr
    }
}

Describe-Suite 'handoff-lint / Claude Code 的 Agent 與 SendMessage（2.1.330 實測的形狀）' {

    # Claude Code 的委派是 Agent（tool_input.prompt、subagent_type），交回原本那個子代理是 SendMessage（tool_input.message；
    # PreToolUse 的 payload 另有一份截短的 content）。規則跟 Codex 的 spawn／send_input 一模一樣。
    function New-FixMessage([string]$roundLine = '- round: 1') {
        return "## meta`n- feature-id: order-cancel`n- mode: fix`n$roundLine`n- spec: bdd-docs/order-cancel/spec.md`n- 發現全文：bdd-docs/order-cancel/review.md`n`n## summary`n照 review.md 的必修修。"
    }

    It-Should 'Agent 帶完整的 handoff → 放行' {
        $r = Invoke-Script $Script -Stdin (New-ClaudeHookPayload -Event 'PreToolUse' -Tool 'Agent' -ToolInput (New-ClaudeAgentCall $ValidBuild))
        Assert-Equal 0 $r.exit "stderr: $($r.stderr)"
    }

    It-Should 'Agent 沒帶 mode → 擋，訊息說擋的是 Agent' {
        $r = Invoke-Script $Script -Stdin (New-ClaudeHookPayload -Event 'PreToolUse' -Tool 'Agent' -ToolInput (New-ClaudeAgentCall 'lab task 1'))
        Assert-Equal 2 $r.exit
        Assert-Match 'missing-mode' $r.stderr
        Assert-Match 'Agent blocked' $r.stderr
    }

    It-Should 'SendMessage 沒帶 mode 是追問 → 放行（跟 send_input 一樣）' {
        # 改版前 SendMessage 被當成一次新的委派：每一次追問都被 missing-mode 擋下。
        $r = Invoke-Script $Script -Stdin (New-ClaudeHookPayload -Event 'PreToolUse' -Tool 'SendMessage' -ToolInput (New-ClaudeSendMessage '剛才那個測試失敗的訊息貼一下前 3 行，順便說 log 在哪。')) -Params @{ Json = $true }
        Assert-Equal 0 $r.exit "追問被擋了：$($r.stdout)"
        $j = $r.stdout | ConvertFrom-Json
        Assert-True $j.follow_up '沒有被認成追問'
        Assert-Equal 'SendMessage' $j.tool
    }

    It-Should 'SendMessage 帶 mode: fix 是修正輪：超過上限 → 擋' {
        $r = Invoke-Script $Script -Stdin (New-ClaudeHookPayload -Event 'PreToolUse' -Tool 'SendMessage' -ToolInput (New-ClaudeSendMessage (New-FixMessage '- round: 4'))) -Params @{ MaxReviewRounds = 3 }
        Assert-Equal 2 $r.exit '修正輪交回原本的 implementer 就繞過了上限'
        Assert-Match 'review-loop-exceeded' $r.stderr
        Assert-Match 'SendMessage blocked' $r.stderr
    }

    It-Should 'SendMessage 合法的修正輪 → 放行，additionalContext 帶「修正輪 N／上限 M」（量的是完整的 message，不是截短的 content）' {
        $r = Invoke-Script $Script -Stdin (New-ClaudeHookPayload -Event 'PreToolUse' -Tool 'SendMessage' -ToolInput (New-ClaudeSendMessage (New-FixMessage '- round: 1'))) -Params @{ MaxReviewRounds = 3 }
        Assert-Equal 0 $r.exit "stderr: $($r.stderr)"
        $out = $r.stdout.Trim() | ConvertFrom-Json
        Assert-Equal 'PreToolUse' $out.hookSpecificOutput.hookEventName
        Assert-Match '修正輪 1／上限 3' $out.hookSpecificOutput.additionalContext
    }
}

Describe-Suite 'handoff-lint / spawn 前先看 effort 跟模型對不對得上（這次 spawn 會不會被 Codex 拒絕）' {

    # Codex（0.154.0／0.162.1 實測）對「effort 不在模型支援之列」的 spawn 直接回錯，子代理根本起不來。
    # 這裡擋下來只是把理由換成改得動的那一句 —— 所以判不準的一律放行（沒有清單快取、清單裡沒有那個模型）。
    # agent 定義從 cwd 的 .codex/agents 讀，所以在暫存專案裡跑（腳本用絕對路徑）。
    $HandoffAbs = (Resolve-Path $Script).Path
    $SpawnRoot = Join-Path ([IO.Path]::GetTempPath()) 'codex-sdlc-spawn-tests'

    function New-SpawnProject([string[]]$tuning) {
        Remove-Item $SpawnRoot -Recurse -Force -ErrorAction SilentlyContinue
        $agents = Join-Path $SpawnRoot 'proj/.codex/agents'
        New-Item -ItemType Directory -Path $agents -Force | Out-Null
        $lines = @('name = "reviewer"', 'description = "x"') + $tuning + @("developer_instructions = '''", '# Reviewer', "'''")
        [IO.File]::WriteAllText((Join-Path $agents 'reviewer.toml'), (($lines -join "`n") + "`n"), [Text.UTF8Encoding]::new($false))
        return (Join-Path $SpawnRoot 'proj')
    }
    # sdlc.ps1 問過 codex 之後留下的那份快取（形狀同 Get-ModelCatalog 寫的）。
    function New-CatalogCache {
        $state = Join-Path $SpawnRoot 'state'
        New-Item -ItemType Directory -Path $state -Force | Out-Null
        $doc = [ordered]@{
            codex = [ordered]@{ path = 'C:\fake\codex.exe'; version = '0.162.1' }; 'read-at' = (Get-Date).ToUniversalTime().ToString('o'); default = 'gpt-big'
            models = @(
                [ordered]@{ slug = 'gpt-big'; visible = $true; priority = 1; defaultEffort = 'low'; efforts = @('low', 'medium', 'high', 'xhigh', 'max', 'ultra') }
                [ordered]@{ slug = 'gpt-mid'; visible = $true; priority = 2; defaultEffort = 'medium'; efforts = @('low', 'medium', 'high', 'xhigh') }
            )
        }
        [IO.File]::WriteAllText((Join-Path $state 'codex-models.json'), ($doc | ConvertTo-Json -Depth 6), [Text.UTF8Encoding]::new($false))
        return $state
    }
    function Invoke-Spawn([string]$proj, [string]$sessionModel, [string]$state, [hashtable]$extraInput = @{}) {
        $ti = @{ agent_type = 'reviewer'; message = $ValidAnalyze }
        foreach ($k in $extraInput.Keys) { $ti[$k] = $extraInput[$k] }
        Push-Location $proj
        try {
            # payload 的 model = 主對話當下用的模型（New-CodexHookPayload 寫死 gpt-5.5，換掉）
            $payload = (New-CodexHookPayload -Event 'PreToolUse' -Tool 'spawn_agent' -ToolInput $ti).Replace('"model":"gpt-5.5"', "`"model`":`"$sessionModel`"")
            return Invoke-Script $HandoffAbs -Stdin $payload -Env @{ CODEX_SDLC_STATE_DIR = $state }
        } finally { Pop-Location }
    }

    It-Should 'agent 釘的 effort 主對話的模型不支援 → 擋，理由附改法、並說不必重開對話；換成支援的模型就放行' {
        $proj = New-SpawnProject @('model_reasoning_effort = "ultra"')
        $state = New-CatalogCache
        try {
            $r = Invoke-Spawn $proj 'gpt-mid' $state
            Assert-Equal 2 $r.exit "stderr: $($r.stderr)"
            Assert-Match 'effort-unsupported' $r.stderr
            Assert-Match 'set agents\.reviewer\.effort=xhigh -Apply' $r.stderr '沒給改法 —— orchestrator 只能把 Codex 的錯原樣丟給使用者'
            Assert-Match '不必重開對話' $r.stderr
            $ok = Invoke-Spawn $proj 'gpt-big' $state
            Assert-Equal 0 $ok.exit "主對話用支援 ultra 的模型，卻被擋了：$($ok.stderr)"
        } finally { Remove-Item $SpawnRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should 'agent 自己釘了模型 → 看那個模型，不看主對話的' {
        $proj = New-SpawnProject @('model = "gpt-big"', 'model_reasoning_effort = "ultra"')
        $state = New-CatalogCache
        try {
            $r = Invoke-Spawn $proj 'gpt-mid' $state
            Assert-Equal 0 $r.exit "agent 用的是 gpt-big（支援 ultra），卻拿主對話的 gpt-mid 判：$($r.stderr)"
        } finally { Remove-Item $SpawnRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '判不準就不判：這台還沒有模型清單的快取 → 放行' {
        $proj = New-SpawnProject @('model_reasoning_effort = "ultra"')
        try {
            $r = Invoke-Spawn $proj 'gpt-mid' (Join-Path $SpawnRoot 'no-state')
            Assert-Equal 0 $r.exit "沒有清單也擋 —— 擋下的理由沒有根據：$($r.stderr)"
        } finally { Remove-Item $SpawnRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should 'spawn 參數帶了模型不支援的 reasoning_effort → 擋，叫它拿掉' {
        $proj = New-SpawnProject @()
        $state = New-CatalogCache
        try {
            $r = Invoke-Spawn $proj 'gpt-mid' $state @{ reasoning_effort = 'ultra' }
            Assert-Equal 2 $r.exit "stderr: $($r.stderr)"
            Assert-Match '拿掉 reasoning_effort' $r.stderr
        } finally { Remove-Item $SpawnRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should 'agent 釘了這台清單裡沒有的模型 → 不擋（Codex 會用 fallback 照跑），但要提醒一行' {
        $proj = New-SpawnProject @('model = "gpt-new"', 'model_reasoning_effort = "high"')
        $state = New-CatalogCache
        try {
            $r = Invoke-Spawn $proj 'gpt-mid' $state
            Assert-Equal 0 $r.exit "stderr: $($r.stderr)"
            Assert-Match '不在這台 Codex 的模型清單裡' $r.stderr
            Assert-Match 'additionalContext' $r.stdout '提醒沒有送到 orchestrator（exit 0 的 stderr 會被 Codex 丟掉）'
        } finally { Remove-Item $SpawnRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

Describe-Suite 'handoff-lint / 同一個檔的必修修了兩輪還在（review-item-stuck）' {

    # 輪數上限數的是整個迴圈；卡住的往往是其中一項。同一個方向修第三次只是再付一輪 implementer ＋ reviewer。
    # 帳記在 bdd-docs/{id}/reviews/fix-rounds.json，只在 hook 在叫、而且放行時記。
    $StDir = 'bdd-docs/order-cancel'
    function Set-StReview([string[]]$files, [string]$verdict = 'FAIL') {
        New-Item -ItemType Directory -Path $StDir -Force | Out-Null
        $n = 0
        $body = ($files | ForEach-Object { $n++; "$n. [必修] $_`:10 —— 已出貨的沒被擋下`n   會怎麼壞：訂單 1002 被取消" }) -join "`n"
        [IO.File]::WriteAllText((Join-Path (Get-Location) "$StDir/review.md"), "VERDICT: $verdict`n`n## 發現`n$body`n", [Text.UTF8Encoding]::new($false))
    }
    function Invoke-StFix([int]$round, [string]$extra = '') {
        $msg = "## meta`n- feature-id: order-cancel`n- mode: fix`n- round: $round`n$extra`n- spec: bdd-docs/order-cancel/spec.md`n`n## summary`n照 review.md 的必修修。"
        return Invoke-Script $Script -Stdin (New-CodexHookPayload -Event 'PreToolUse' -Tool 'spawn_agent' -ToolInput @{ message = $msg }) -Params @{ MaxReviewRounds = 5 }
    }
    function Get-StLedger { $p = Join-Path (Get-Location) "$StDir/reviews/fix-rounds.json"; if (Test-Path $p) { return (Get-Content $p -Raw -Encoding UTF8 | ConvertFrom-Json) } }

    It-Should '同一個檔三次審核都有必修 → 第 3 輪擋下；使用者同意（stuck-approved: yes）→ 放行' {
        try {
            Set-StReview @('src/Orders/CancelService.cs')
            Assert-Equal 0 (Invoke-StFix 1).exit
            Assert-Equal 0 (Invoke-StFix 2).exit '修過一次還在就擋 —— 那一輪該換做法，不是停'
            $r = Invoke-StFix 3
            Assert-Equal 2 $r.exit '修了兩輪還在卻照樣放行第三輪'
            Assert-Match 'review-item-stuck' $r.stderr
            Assert-Match 'CancelService\.cs' $r.stderr
            Assert-Match '交回使用者' $r.stderr
            Assert-Equal 0 (Invoke-StFix 3 '- stuck-approved: yes').exit '使用者同意再修一輪還是被擋'
        } finally { Remove-Item 'bdd-docs' -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '每一輪是不同的檔 → 不擋（卡住的是同一項，不是輪數）' {
        try {
            Set-StReview @('src/A.cs'); Assert-Equal 0 (Invoke-StFix 1).exit
            Set-StReview @('src/B.cs'); Assert-Equal 0 (Invoke-StFix 2).exit
            Set-StReview @('src/A.cs'); Assert-Equal 0 (Invoke-StFix 3).exit 'A 中間斷過一輪，不算連續'
        } finally { Remove-Item 'bdd-docs' -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '帳被刪了 → 不擋（安全的一側：照舊跑到輪數上限）' {
        try {
            Set-StReview @('src/A.cs')
            Assert-Equal 0 (Invoke-StFix 1).exit
            Assert-Equal 0 (Invoke-StFix 2).exit
            Remove-Item "$StDir/reviews/fix-rounds.json" -Force
            Assert-Equal 0 (Invoke-StFix 3).exit
        } finally { Remove-Item 'bdd-docs' -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should 'round 1 重新起算：上一個修正迴圈的帳不帶進來' {
        try {
            Set-StReview @('src/A.cs')
            Assert-Equal 0 (Invoke-StFix 1).exit
            Assert-Equal 0 (Invoke-StFix 2).exit
            Assert-Equal 0 (Invoke-StFix 1).exit   # 下一次迭代的第一個修正輪
            $l = Get-StLedger
            Assert-Equal 1 @($l.rounds.PSObject.Properties).Count "上一個迴圈的第 2 輪還在帳裡：$($l.rounds | ConvertTo-Json -Compress)"
            Assert-Equal 0 (Invoke-StFix 2).exit '新迴圈的第 2 輪被舊帳算成第 3 次'
        } finally { Remove-Item 'bdd-docs' -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '手動跑（不是 hook 在叫）不記帳；審核 PASS 不記帳' {
        try {
            Set-StReview @('src/A.cs')
            $msg = (Get-FixHandoff 1)
            Assert-Equal 0 (Invoke-Script $Script -Stdin (New-Payload -Prompt $msg) -Params @{ MaxReviewRounds = 5 }).exit
            Assert-True (-not (Get-StLedger)) '手動跑一次就記了一輪'
            Set-StReview @() 'PASS'
            Assert-Equal 0 (Invoke-StFix 1).exit
            Assert-True (-not (Get-StLedger)) 'PASS 也記了帳'
        } finally { Remove-Item 'bdd-docs' -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

Describe-Suite 'handoff-lint / 審核有 [需決定]：使用者選過才交回修（review-decision-pending）' {

    # 幾種修法使用者看到的行為不同 → reviewer 寫成 [需決定]。implementer 猜錯就白付一輪；3c 要錯兩輪才交回使用者。
    $DdDir = 'bdd-docs/order-cancel'
    function Set-DdReview([string]$body, [string]$verdict = 'FAIL') {
        New-Item -ItemType Directory -Path $DdDir -Force | Out-Null
        [IO.File]::WriteAllText((Join-Path (Get-Location) "$DdDir/review.md"), "VERDICT: $verdict`n`n## 發現`n$body`n", [Text.UTF8Encoding]::new($false))
    }
    function Invoke-DdFix([string]$extra = '', [string]$mode = 'fix') {
        $msg = "## meta`n- feature-id: order-cancel`n- mode: $mode`n- round: 1`n$extra`n- spec: bdd-docs/order-cancel/spec.md`n`n## summary`n照 review.md 修。"
        return Invoke-Script $Script -Stdin (New-CodexHookPayload -Event 'PreToolUse' -Tool 'spawn_agent' -ToolInput @{ message = $msg })
    }
    $DdItem = "1. [需決定] src/Orders/CancelService.cs:40 —— 已出貨的訂單取消時沒有任何處理`n   會怎麼壞：訂單 1002 取消後狀態錯亂`n   選項：A. 擋下並顯示「已出貨不能取消」｜B. 自動轉成退貨申請`n   推薦：A —— 不必新增退貨流程"

    It-Should '沒帶 decision → 擋下並指名那個檔；帶了那個檔的 decision → 放行' {
        try {
            Set-DdReview $DdItem
            $r = Invoke-DdFix
            Assert-Equal 2 $r.exit 'review.md 有 [需決定]，沒問使用者就交回修了'
            Assert-Match 'review-decision-pending' $r.stderr
            Assert-Match 'CancelService\.cs' $r.stderr
            Assert-Match 'decision:' $r.stderr
            Assert-Equal 2 (Invoke-DdFix '- decision: src/Other.cs —— A').exit '別的檔的 decision 也算數了'
            $r = Invoke-DdFix '- decision: src/Orders/CancelService.cs —— A 擋下並顯示「已出貨不能取消」'
            Assert-Equal 0 $r.exit "帶了使用者的選擇還是被擋：$($r.stderr)"
        } finally { Remove-Item 'bdd-docs' -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '只有 [必修]、或 review.md 是 PASS、或不是修正輪 → 不要求 decision' {
        try {
            Set-DdReview "1. [必修] src/Orders/CancelService.cs:40 —— 已出貨的沒被擋下`n   會怎麼壞：x"
            Assert-Equal 0 (Invoke-DdFix).exit '只有 [必修] 卻要求 decision'
            Set-DdReview $DdItem 'PASS'
            Assert-Equal 0 (Invoke-DdFix).exit 'PASS 的 review.md 不該要求 decision'
            Set-DdReview $DdItem
            $msg = "## meta`n- feature-id: order-cancel`n- mode: code`n- spec: bdd-docs/order-cancel/spec.md`n`n## summary`n審實作。"
            Assert-Equal 0 (Invoke-Script $Script -Stdin (New-CodexHookPayload -Event 'PreToolUse' -Tool 'spawn_agent' -ToolInput @{ message = $msg })).exit '審核的委派不該被要求 decision'
        } finally { Remove-Item 'bdd-docs' -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '[需決定] 也記進修正輪的帳（同一個檔卡住照樣算）' {
        try {
            Set-DdReview $DdItem
            Assert-Equal 0 (Invoke-DdFix '- decision: src/Orders/CancelService.cs —— A').exit
            $ledger = Get-Content (Join-Path (Get-Location) "$DdDir/reviews/fix-rounds.json") -Raw -Encoding UTF8 | ConvertFrom-Json
            Assert-Match 'CancelService\.cs' (@($ledger.rounds.'1') -join ',') '[需決定] 的檔沒記進帳 —— 選了之後再修不掉也不會被判卡住'
        } finally { Remove-Item 'bdd-docs' -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

Describe-Suite 'handoff-lint / -SelfCheck（Codex hooks 跑不起來時 orchestrator 自己跑）' {

    # 組織政策只允許管理員部署的 hooks、管理員又不部署時，這支一次都不會被 Codex 叫。orchestrator 照 AGENTS.md 自己把
    # handoff 從 stdin 交進來 —— 檢查要跟 hook 一模一樣，而 hook 才做的兩件事（記帳、把修正輪那一行交給它）不能少：
    # 少了記帳，「修了兩輪還在」永遠判不出來；少了那一行，設成 5 輪時它照預設在第 3 輪停下。
    $ScDir = 'bdd-docs/order-cancel'
    function Set-ScReview([string]$file) {
        New-Item -ItemType Directory -Path $ScDir -Force | Out-Null
        [IO.File]::WriteAllText((Join-Path (Get-Location) "$ScDir/review.md"), "VERDICT: FAIL`n`n## 發現`n1. [必修] $file`:10 —— 已出貨的沒被擋下`n", [Text.UTF8Encoding]::new($false))
    }
    function Invoke-ScFix([int]$round) {
        $msg = "## meta`n- feature-id: order-cancel`n- mode: fix`n- round: $round`n- spec: bdd-docs/order-cancel/spec.md`n`n## summary`n照 review.md 的必修修。"
        return Invoke-Script $Script -Stdin $msg -Params @{ MaxReviewRounds = 5; SelfCheck = $true }
    }

    It-Should '放行：stdout 說通過，修正輪那一行也在 stdout（沒有 hook 替它轉成 additionalContext）' {
        try {
            Set-ScReview 'src/A.cs'
            $r = Invoke-ScFix 1
            Assert-Equal 0 $r.exit "stderr: $($r.stderr)"
            Assert-Match '通過' $r.stdout
            Assert-Match '修正輪 1／上限 5' $r.stdout 'orchestrator 不讀設定檔，知道上限的唯一途徑就是這一行'
            Assert-True ($r.stdout -notmatch 'hookSpecificOutput') '不是 hook 在叫，卻寫了 hook 的 JSON'
        } finally { Remove-Item 'bdd-docs' -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '記帳：同一個檔修了兩輪還在 → 第 3 輪擋下（跟 hook 一樣）' {
        try {
            Set-ScReview 'src/A.cs'
            Assert-Equal 0 (Invoke-ScFix 1).exit
            Assert-Equal 0 (Invoke-ScFix 2).exit
            $r = Invoke-ScFix 3
            Assert-Equal 2 $r.exit '-SelfCheck 沒記帳 —— 沒有 hooks 的機器永遠判不出「修了兩輪還在」'
            Assert-Match 'review-item-stuck' $r.stderr
        } finally { Remove-Item 'bdd-docs' -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '違規照樣擋：超過上限 → exit 2' {
        $r = Invoke-Script $Script -Stdin (Get-FixHandoff 4) -Params @{ SelfCheck = $true; MaxReviewRounds = 3 }
        Assert-Equal 2 $r.exit
        Assert-Match 'review-loop-exceeded' $r.stderr
    }
}
