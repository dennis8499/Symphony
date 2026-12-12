# test-delivery-check.ps1
# delivery-check 是 ⑥ 唯一的機械檢查：它說 OK，orchestrator 就回報交付。最危險的失效是「該紅的時候綠」——
# 漏寫一項殘留風險、最後一輪修正之後沒重跑測試、審核 FAIL 卻當成可以交付，每一種都要有一條必紅的案例。

$DcScript = (Resolve-Path '.codex/scripts/delivery-check.ps1').Path
$DcRoot   = Join-Path ([IO.Path]::GetTempPath()) 'codex-delivery-check-tests'
$DcUtf8   = [Text.UTF8Encoding]::new($false)

$DcSpecBody = @'
# cancel-order —— 客戶可以取消還沒出貨的訂單

## 驗收條件

```gherkin
# feature-id: cancel-order
Feature: 取消訂單
  Scenario: 未出貨的訂單可以取消
    Given 訂單 1001 的狀態是「已付款」
    When 客戶取消訂單 1001
    Then 訂單 1001 的狀態變成「已取消」

  Scenario: 已出貨的訂單不能取消
    Given 訂單 1002 的狀態是「已出貨」
    When 客戶取消訂單 1002
    Then 系統拒絕並顯示「已出貨的訂單不能取消」
```

驗收層：application service
'@

$DcDelivery = @'

## 交付 —— 2026-10-29

- 怎麼驗的：dotnet test（2 passed）＋ gherkin-check
- 殘留風險：無
'@

$DcFeature = @'
# feature-id: cancel-order
Feature: 取消訂單
  Scenario: 未出貨的訂單可以取消
    Given 訂單 1001 的狀態是「已付款」
    When 客戶取消訂單 1001
    Then 訂單 1001 的狀態變成「已取消」

  @regression
  Scenario: 已出貨的訂單不能取消
    Given 訂單 1002 的狀態是「已出貨」
    When 客戶取消訂單 1002
    Then 系統拒絕並顯示「已出貨的訂單不能取消」
'@

$DcReviewPass = @'
VERDICT: PASS

## 發現
1. [建議] src/Orders/CancelService.cs:12 —— 方法太長
   會怎麼壞：不會壞，只是難讀

## 沒問題的部分
測試斷言都來自驗收條件的值。
'@

$DcReviewFail = @'
VERDICT: FAIL

## 發現
1. [必修] src/Orders/CancelService.cs:40 —— 已出貨的訂單沒有被擋下
   會怎麼壞：訂單 1002（已出貨）取消後狀態變成「已取消」
'@

function New-DcTrx([string[]]$passed) {
    $res = ''; $defs = ''; $i = 0
    foreach ($k in $passed) {
        $i++; $id = "00000000-0000-0000-0000-{0:D12}" -f $i
        $res  += "<UnitTestResult testId=""$id"" testName=""$k"" outcome=""Passed"" />"
        $defs += "<UnitTest name=""$k"" id=""$id""><TestMethod className=""Tests.CancelOrderFeature"" name=""$k"" /></UnitTest>"
    }
    return "<TestRun xmlns=""http://microsoft.com/schemas/VisualStudio/TeamTest/2010""><Results>$res</Results><TestDefinitions>$defs</TestDefinitions><ResultSummary outcome=""Completed""><Counters total=""$i"" executed=""$i"" passed=""$i"" failed=""0"" notExecuted=""0"" inconclusive=""0"" /></ResultSummary></TestRun>"
}

function Write-DcFile([string]$rel, [string]$text) {
    $p = Join-Path $DcRoot $rel
    New-Item -ItemType Directory -Path (Split-Path $p -Parent) -Force | Out-Null
    [IO.File]::WriteAllText($p, $text, $DcUtf8)
}

# 一個交付得出去的專案：spec（含交付一節）、PASS 的審核、.feature、src、已 commit，結果檔比所有改過的檔新。
function New-DcProject([string]$spec = ($DcSpecBody + $DcDelivery), [string]$feature = $DcFeature, [string]$review = $DcReviewPass,
                       [string[]]$tests = @('未出貨的訂單可以取消', '已出貨的訂單不能取消'), [switch]$NoGit) {
    Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue
    Write-DcFile 'bdd-docs/cancel-order/spec.md' $spec
    if ($feature) { Write-DcFile 'tests/Features/CancelOrder.feature' $feature }
    if ($review)  { Write-DcFile 'bdd-docs/cancel-order/review.md' $review }
    Write-DcFile 'src/Orders/CancelService.cs' 'class CancelService {}'
    if (-not $NoGit) {
        Push-Location $DcRoot
        try {
            git init -q 2>$null; git add -A 2>$null
            git -c user.email=t@t -c user.name=t -c commit.gpgsign=false commit -q -m base 2>$null
        } finally { Pop-Location }
    }
    Write-DcFile 'TestResults/run.trx' (New-DcTrx $tests)
}

function Invoke-Dc([hashtable]$extra = @{}, [switch]$NoResults) {
    Push-Location $DcRoot
    try {
        $p = @{ FeatureId = 'cancel-order'; Json = $true }
        if (-not $NoResults) { $p['TestResults'] = 'TestResults/run.trx' }
        foreach ($k in $extra.Keys) { $p[$k] = $extra[$k] }
        $r = Invoke-Script $DcScript -Params $p
        $r | Add-Member -NotePropertyName json -NotePropertyValue $(try { $r.stdout | ConvertFrom-Json } catch { $null })
        $r | Add-Member -NotePropertyName codes -NotePropertyValue @($r.json.problems | ForEach-Object { $_.code })
        return $r
    } finally { Pop-Location }
}

Describe-Suite 'delivery-check / 交付得出去的那一份要綠' {

    It-Should '審核 PASS、gherkin-check 通過、交付一節寫了殘留風險 → exit 0' {
        New-DcProject
        try {
            $r = Invoke-Dc
            Assert-Equal 0 $r.exit "stdout: $($r.stdout) stderr: $($r.stderr)"
            Assert-Equal 'PASS' $r.json.review.verdict
            Assert-True $r.json.gherkin.passed
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '不帶 -Json：一行 OK，附「外部來源只用替身驗過」的提醒（那一項這支看不到）' {
        New-DcProject
        try {
            Push-Location $DcRoot
            try { $r = Invoke-Script $DcScript -Params @{ FeatureId = 'cancel-order'; TestResults = 'TestResults/run.trx' } } finally { Pop-Location }
            Assert-Equal 0 $r.exit "stderr: $($r.stderr)"
            Assert-Match '\[delivery-check\] OK' $r.stdout
            Assert-Match '替身' $r.stdout
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '沒有 .feature 的需求（bug 修復、沒有行為變更）不要求結果檔' {
        New-DcProject -spec "# cancel-order —— 修好取消按鈕`n`n回歸測試：tests/CancelTests.cs::已出貨不能取消`n$DcDelivery" -feature ''
        try {
            $r = Invoke-Dc -NoResults
            Assert-Equal 0 $r.exit "stdout: $($r.stdout)"
            Assert-True (-not $r.json.gherkin.applicable)
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '不是 git repo 也找得到 .feature' {
        New-DcProject -NoGit
        try {
            $r = Invoke-Dc
            Assert-Equal 0 $r.exit "stdout: $($r.stdout)"
            Assert-Equal 1 @($r.json.gherkin.features).Count
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

Describe-Suite 'delivery-check / 交付一節' {

    It-Should '沒有「## 交付」一節 → 紅' {
        New-DcProject -spec $DcSpecBody
        try {
            $r = Invoke-Dc
            Assert-Equal 2 $r.exit
            Assert-True ('no-delivery-section' -in $r.codes) "codes: $($r.codes -join ',')"
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '最後那一節沒寫殘留風險 → 紅（「無」也要寫出來）' {
        New-DcProject -spec ($DcSpecBody + "`n## 交付 —— 2026-10-29`n`n- 怎麼驗的：dotnet test`n")
        try {
            $r = Invoke-Dc
            Assert-Equal 2 $r.exit
            Assert-True ('delivery-no-risk-line' -in $r.codes) "codes: $($r.codes -join ',')"
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '@manual 的 scenario 沒寫進交付 → 紅；寫了「待人工驗證」→ 綠' {
        New-DcProject -feature ($DcFeature -replace '@regression', '@manual') -tests @('未出貨的訂單可以取消')
        try {
            $r = Invoke-Dc
            Assert-Equal 2 $r.exit "stdout: $($r.stdout)"
            Assert-True ('delivery-missing-risk' -in $r.codes)
            Assert-Match '已出貨的訂單不能取消' (@($r.json.delivery.missing) -join ' ')

            Write-DcFile 'bdd-docs/cancel-order/spec.md' ($DcSpecBody + ($DcDelivery -replace '殘留風險：無', "殘留風險：`n  - 待人工驗證：已出貨的訂單不能取消"))
            $r = Invoke-Dc
            Assert-Equal 0 $r.exit "寫了還是紅；stdout: $($r.stdout)"
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '早幾輪「接受不修」的必修只留在快照裡，也要寫進交付' {
        # 「上一輪必修的交代」只涵蓋上一輪：第 1 輪接受不修的，到第 3 輪的 review.md 已經看不到了
        New-DcProject
        try {
            Write-DcFile 'bdd-docs/cancel-order/reviews/20261029-010000.md' ($DcReviewFail + "`n## 上一輪必修的交代`n- src/Orders/Refund.cs:8 —— 退款金額四捨五入：接受不修 —— 使用者說月底統一調帳`n")
            $r = Invoke-Dc
            Assert-Equal 2 $r.exit "快照裡接受不修的沒列也過了；stdout: $($r.stdout)"
            Assert-Match 'Refund\.cs' (@($r.json.delivery.missing) -join ' ')

            Write-DcFile 'bdd-docs/cancel-order/spec.md' ($DcSpecBody + ($DcDelivery -replace '殘留風險：無', '殘留風險：Refund.cs:8 退款四捨五入接受不修（月底調帳）'))
            Assert-Equal 0 (Invoke-Dc).exit '寫了檔名還是紅'
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '前幾次迭代的交付已經列過的，不必再列一次' {
        $spec = $DcSpecBody + "`n## 交付 —— 2026-10-01`n`n- 殘留風險：待人工驗證：已出貨的訂單不能取消`n`n## 迭代 2 —— 加退款`n" + $DcDelivery
        New-DcProject -spec $spec -feature ($DcFeature -replace '@regression', '@manual') -tests @('未出貨的訂單可以取消')
        try {
            $r = Invoke-Dc @{ Json = $true }
            Assert-True ('delivery-missing-risk' -notin $r.codes) "前一次交付列過的又被要求一次；codes: $($r.codes -join ',')"
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '要列的項目很多時，收據有界：只列前 5 項，其餘給數量' {
        New-DcProject
        try {
            $lines = (1..8 | ForEach-Object { "- src/M$_.cs:1 —— 問題 $_：接受不修 —— 理由 $_" }) -join "`n"
            Write-DcFile 'bdd-docs/cancel-order/review.md' ($DcReviewPass + "`n## 上一輪必修的交代`n$lines`n")
            $r = Invoke-Dc
            $p = @($r.json.problems | Where-Object code -eq 'delivery-missing-risk')[0]
            Assert-Equal 5 @($p.items).Count
            Assert-Equal 3 $p.omitted
            Assert-Equal 8 @($r.json.delivery.missing).Count 'JSON 的 missing 是完整清單'
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

Describe-Suite 'delivery-check / 審核' {

    It-Should '沒有 review.md → 紅（⑤ 沒跑過）' {
        New-DcProject -review ''
        try {
            $r = Invoke-Dc
            Assert-Equal 2 $r.exit
            Assert-True ('no-review' -in $r.codes)
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '審核 FAIL（使用者接受了這一版）：每一項必修沒寫進交付 → 紅；寫了 → 綠' {
        New-DcProject -review $DcReviewFail
        try {
            $r = Invoke-Dc
            Assert-Equal 2 $r.exit 'FAIL 的必修沒列進殘留風險就放行了'
            Assert-Match 'CancelService\.cs:40' (@($r.json.delivery.missing) -join ' ')

            Write-DcFile 'bdd-docs/cancel-order/spec.md' ($DcSpecBody + ($DcDelivery -replace '殘留風險：無', '殘留風險：未修 src/Orders/CancelService.cs:40 已出貨的沒被擋下（使用者接受這一版）'))
            $r = Invoke-Dc
            Assert-Equal 0 $r.exit "stdout: $($r.stdout)"
            Assert-Equal 'FAIL' $r.json.review.verdict
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should 'FAIL 卻解析不到任何 [必修] → 紅（不能當成「接受了」）' {
        New-DcProject -review "VERDICT: FAIL`n`n## 發現`n- 必修：CancelService 有問題`n"
        try {
            $r = Invoke-Dc
            Assert-Equal 2 $r.exit
            Assert-True ('review-fail-without-must' -in $r.codes)
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

Describe-Suite 'delivery-check / 驗收條件' {

    It-Should '有 .feature 卻沒給結果檔 → 紅' {
        New-DcProject
        try {
            $r = Invoke-Dc -NoResults
            Assert-Equal 2 $r.exit
            Assert-True ('no-test-results' -in $r.codes)
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '最後一輪修正之後沒重跑測試（結果檔比改過的檔舊）→ 紅' {
        New-DcProject
        try {
            (Get-Item (Join-Path $DcRoot 'TestResults/run.trx')).LastWriteTimeUtc = [DateTime]::UtcNow.AddMinutes(-10)
            Write-DcFile 'src/Orders/CancelService.cs' 'class CancelService { /* 修正輪改過 */ }'
            $r = Invoke-Dc
            Assert-Equal 2 $r.exit 'implementer 當時的綠燈被當成現在的'
            Assert-True ('gherkin' -in $r.codes)
            Assert-Match '結果檔比這些改過的檔舊' (@(@($r.json.problems | Where-Object code -eq 'gherkin')[0].items) -join ' ')
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '有一條 scenario 沒有測試 → 紅' {
        New-DcProject -tests @('未出貨的訂單可以取消')
        try {
            $r = Invoke-Dc
            Assert-Equal 2 $r.exit
            Assert-Match '找不到這條 scenario 的測試：已出貨的訂單不能取消' (@(@($r.json.problems | Where-Object code -eq 'gherkin')[0].items) -join ' ')
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should 'spec 有 Gherkin、repo 裡卻找不到那個 feature-id 的 .feature → 紅' {
        New-DcProject -feature ($DcFeature -replace 'feature-id: cancel-order', 'feature-id: cancel-order-v2')
        try {
            $r = Invoke-Dc
            Assert-Equal 2 $r.exit
            Assert-True ('feature-not-found' -in $r.codes) "codes: $($r.codes -join ',')"
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '給的結果檔不存在 → 紅，不是當成沒給' {
        New-DcProject
        try {
            $r = Invoke-Dc @{ TestResults = 'TestResults/nope.trx' }
            Assert-Equal 2 $r.exit
            Assert-True ('test-results-missing' -in $r.codes)
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

Describe-Suite 'delivery-check / 輸入錯誤' {

    It-Should 'feature-id 不合法（../）或找不到 spec.md → exit 1' {
        New-DcProject
        try {
            Assert-Equal 1 (Invoke-Dc @{ FeatureId = '../cancel-order' }).exit
            Assert-Equal 1 (Invoke-Dc @{ FeatureId = 'no-such-feature' }).exit
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

Describe-Suite 'delivery-check / 前後端分成兩個 repo、工作流裝在外層' {

    It-Should '.feature 在巢狀 repo（workspace/frontend）裡 → 找得到，照樣綠' {
        # 根目錄的 git ls-files 不會走進巢狀 repo：以前這裡永遠是 feature-not-found，⑥ 交不出去。
        New-DcProject -NoGit
        Remove-Item (Join-Path $DcRoot 'tests') -Recurse -Force
        Write-DcFile 'frontend/tests/Features/CancelOrder.feature' $DcFeature
        # 巢狀的先建：反過來的話，根目錄的 repo 會把 frontend/ 的檔當成自己的追蹤進去。
        foreach ($d in @((Join-Path $DcRoot 'frontend'), $DcRoot)) {
            git -C $d init -q 2>$null; git -C $d add -A 2>$null
            git -C $d -c user.email=t@t -c user.name=t -c commit.gpgsign=false commit -q -m base 2>$null
        }
        Write-DcFile 'TestResults/run.trx' (New-DcTrx @('未出貨的訂單可以取消', '已出貨的訂單不能取消'))
        try {
            $r = Invoke-Dc
            Assert-True ('feature-not-found' -notin $r.codes) "巢狀 repo 裡的 .feature 沒找到：$($r.stdout)"
            Assert-Equal 0 $r.exit "stdout: $($r.stdout)"
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

Describe-Suite 'delivery-check / 寫檔時那兩道 gate 交付前再跑一次（hooks 跑不起來時這是最後一道）' {

    # 公司政策只允許管理員部署的 hooks 時，dlp-gate／guideline-gate 寫檔時一次都沒跑 —— 下面每一種以前都直接交付出去。

    It-Should 'bdd-docs 的產出有殘留的敏感資料 → 紅，只列類別與行號' {
        New-DcProject
        Write-DcFile 'bdd-docs/cancel-order/current-state.md' "# 現況`n`n連線：Server=db01;Initial Catalog=Orders;User Id=sa;`n"
        try {
            $r = Invoke-Dc
            Assert-Equal 2 $r.exit "殘留沒被擋：$($r.stdout)"
            Assert-True ('dlp-residual' -in $r.codes) "codes: $($r.codes -join ',')"
            $items = @(@($r.json.problems | Where-Object code -eq 'dlp-residual')[0].items) -join ' '
            Assert-Match 'current-state\.md' $items
            Assert-True ($items -notmatch 'db01') "收據把敏感值本身印出來了：$items"
            Assert-Equal 'failed' $r.json.gates.dlp
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '這次改過的檔違反 block 規則 → 紅；沒改過的舊檔裡的違規不算' {
        New-DcProject
        Write-DcFile 'guidelines/rules.json' '{ "rules": [ { "id": "no-nolock", "applies-to": ["**/*.sql"], "pattern": "(?i)NOLOCK", "severity": "block", "message": "禁止 NOLOCK", "fix": "改用快照隔離" } ] }'
        Write-DcFile 'db/Old.sql' "SELECT Id FROM T WITH (NOLOCK)`n"
        Push-Location $DcRoot
        try { git add -A 2>$null; git -c user.email=t@t -c user.name=t -c commit.gpgsign=false commit -q -m old 2>$null } finally { Pop-Location }
        Write-DcFile 'db/New.sql' "SELECT Id FROM Orders WITH (NOLOCK)`n"   # 這次新增、還沒 commit
        Write-DcFile 'TestResults/run.trx' (New-DcTrx @('未出貨的訂單可以取消', '已出貨的訂單不能取消'))
        try {
            $r = Invoke-Dc
            Assert-Equal 2 $r.exit "block 規則的違規被交付出去了：$($r.stdout)"
            Assert-True ('guideline-block' -in $r.codes) "codes: $($r.codes -join ',')"
            $items = @(@($r.json.problems | Where-Object code -eq 'guideline-block')[0].items) -join ' '
            Assert-Match 'db/New\.sql:1 —— no-nolock' $items
            Assert-True ($items -notmatch 'Old\.sql') "沒改過的舊檔被算進來了：$items"
            Remove-Item (Join-Path $DcRoot 'db/New.sql')
            $r = Invoke-Dc
            Assert-Equal 0 $r.exit "只剩舊檔的違規時應該綠：$($r.stdout)"
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '前後端兩個 repo：巢狀 repo 裡改過的檔也掃' {
        New-DcProject -NoGit
        Write-DcFile 'guidelines/rules.json' '{ "rules": [ { "id": "no-nolock", "applies-to": ["**/*.sql"], "pattern": "(?i)NOLOCK", "severity": "block", "message": "禁止 NOLOCK", "fix": "改用快照隔離" } ] }'
        Write-DcFile 'backend/db/Base.sql' "SELECT 1`n"
        $be = Join-Path $DcRoot 'backend'
        git -C $be init -q 2>$null; git -C $be add -A 2>$null; git -C $be -c user.email=t@t -c user.name=t -c commit.gpgsign=false commit -q -m base 2>$null
        Write-DcFile 'backend/db/New.sql' "SELECT Id FROM Orders WITH (NOLOCK)`n"
        Write-DcFile 'TestResults/run.trx' (New-DcTrx @('未出貨的訂單可以取消', '已出貨的訂單不能取消'))
        try {
            $r = Invoke-Dc
            Assert-True ('guideline-block' -in $r.codes) "巢狀 repo 的改動沒被掃到：$($r.stdout)"
            Assert-Match 'backend/db/New\.sql' (@(@($r.json.problems | Where-Object code -eq 'guideline-block')[0].items) -join ' ')
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '改動碰到元件規範、spec.md 沒列 → 紅（component-guideline-unlisted）；列了 → 綠' {
        # implementer／reviewer 只讀 spec.md 列的元件規範：沒列就是沒人照 Kafka 標準寫、也沒人照它審，而測試照樣全綠。
        New-DcProject
        Write-DcFile 'guidelines/components/kafka.md' "---`napplies-when:`n  paths: [`"**/Messaging/**`"]`n---`n## MUST`n- topic 照命名規則`n"
        Push-Location $DcRoot
        try { git add -A 2>$null; git -c user.email=t@t -c user.name=t -c commit.gpgsign=false commit -q -m comp 2>$null } finally { Pop-Location }
        Write-DcFile 'src/Messaging/OrderPublisher.cs' 'class OrderPublisher {}'
        Write-DcFile 'TestResults/run.trx' (New-DcTrx @('未出貨的訂單可以取消', '已出貨的訂單不能取消'))
        try {
            $r = Invoke-Dc
            Assert-Equal 2 $r.exit "碰到 Kafka 卻沒列，交付出去了：$($r.stdout)"
            Assert-True ('component-guideline-unlisted' -in $r.codes) "codes: $($r.codes -join ',')"
            Assert-Match 'kafka\.md —— src/Messaging/OrderPublisher\.cs' (@(@($r.json.problems | Where-Object code -eq 'component-guideline-unlisted')[0].items) -join ' ')
            Assert-Equal 'failed' $r.json.gates.components

            Write-DcFile 'bdd-docs/cancel-order/spec.md' ($DcSpecBody + "`n- 元件規範：guidelines/components/kafka.md`n" + $DcDelivery)
            Write-DcFile 'TestResults/run.trx' (New-DcTrx @('未出貨的訂單可以取消', '已出貨的訂單不能取消'))
            # 列進 spec.md 的元件規範，它的 MUST 也要在審核的「規範核對」逐條判過（5.3.0）
            $r = Invoke-Dc
            Assert-Equal 2 $r.exit '列了，但審核沒逐條判 kafka.md 的 MUST，卻交付得出去'
            Assert-Match 'components/kafka\.md#M1' (@(@($r.json.problems | Where-Object code -eq 'guideline-check-missing')[0].items) -join ' ')
            Write-DcFile 'bdd-docs/cancel-order/review.md' ($DcReviewPass + "`n## 規範核對`n- components/kafka.md#M1：符合`n")
            $r = Invoke-Dc
            Assert-Equal 0 $r.exit "列了、也逐條判過，還是紅：$($r.stdout)"
            Assert-Equal 'passed' $r.json.gates.components
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '乾淨的時候 OK 那一行講兩道 gate 的結果（不是 git 時講明規範沒掃）' {
        New-DcProject -NoGit
        try {
            Push-Location $DcRoot
            try { $r = Invoke-Script $DcScript -Params @{ FeatureId = 'cancel-order'; TestResults = 'TestResults/run.trx' } } finally { Pop-Location }
            Assert-Equal 0 $r.exit "stderr: $($r.stderr)"
            Assert-Match '殘留掃描：通過' $r.stdout
            Assert-Match '規範：不是 git' $r.stdout
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

Describe-Suite 'delivery-check / UI 驗收方式（gherkin-check 第 6 項帶上來）' {

    It-Should '驗收層 UI 沒寫驗收方式 → gherkin 問題裡指名「驗收方式」、修法指回 ③；補上且每個 project 都過 → 綠' {
        $ui = $DcSpecBody -replace '驗收層：application service', '驗收層：UI（瀏覽器）'
        $pw = "`n驗收方式：playwright｜chromium｜1280x800｜後端：替身（依 openapi.yaml）`n"
        $junit = '<testsuites id="" name=""><testsuite name="cancel.feature.spec.js" hostname="chromium" tests="2" skipped="0">' +
                 '<testcase name="取消訂單 › 未出貨的訂單可以取消" /><testcase name="取消訂單 › 已出貨的訂單不能取消" /></testsuite></testsuites>'
        try {
            New-DcProject -spec ($ui + $DcDelivery)
            $r = Invoke-Dc
            Assert-Equal 2 $r.exit "沒寫驗收方式卻交付得出去：$($r.stdout)"
            $g = @($r.json.problems | Where-Object code -eq 'gherkin')[0]
            Assert-Match '驗收方式：驗收層是 UI' (@($g.items) -join '|')
            Assert-Match '回 ③' $g.fix

            New-DcProject -spec ($ui + $pw + $DcDelivery)
            Write-DcFile 'TestResults/junit.xml' $junit
            (Get-Item (Join-Path $DcRoot 'TestResults/junit.xml')).LastWriteTimeUtc = [DateTime]::UtcNow.AddMinutes(1)
            $r = Invoke-Dc @{ TestResults = 'TestResults/junit.xml' }
            Assert-Equal 0 $r.exit "stdout: $($r.stdout) stderr: $($r.stderr)"

            Write-DcFile 'TestResults/junit.xml' ($junit -replace 'hostname="chromium"', 'hostname="firefox"')
            (Get-Item (Join-Path $DcRoot 'TestResults/junit.xml')).LastWriteTimeUtc = [DateTime]::UtcNow.AddMinutes(1)
            $r = Invoke-Dc @{ TestResults = 'TestResults/junit.xml' }
            Assert-Equal 2 $r.exit "沒在 chromium 跑卻交付得出去：$($r.stdout)"
            $g = @($r.json.problems | Where-Object code -eq 'gherkin')[0]
            Assert-Match '沒有在驗收方式宣告的 project 通過：未出貨的訂單可以取消（chromium）' (@($g.items) -join '|')
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    # 5.2.1：spec 一個後端區塊、一個前端區塊，各落一份 .feature。delivery-check 帶 -AllFeatures 叫 gherkin-check ——
    # 少落一層的那一份要紅；兩份都在、兩套結果都給就綠（以前兩份 .feature 都被要求含全部情境，後端還被要 Chromium 的證據）。
    It-Should '前後端兩個區塊：UI 那份 .feature 還沒落地 → 紅、指名那個區塊；兩份都在、兩套結果都給 → 綠' {
        $fence = '```'
        $uiFeature = "# feature-id: cancel-order`nFeature: 取消訂單畫面`n  Scenario: 在訂單頁按取消`n    Given 客戶在訂單 1001 的頁面`n    When 客戶按「取消訂單」`n    Then 畫面顯示「訂單已取消」`n"
        $spec = $DcSpecBody + "`n`n${fence}gherkin`n$uiFeature$fence`n`n驗收層：UI（瀏覽器）`n驗收方式：playwright｜chromium｜1280x800｜後端：真實`n" + $DcDelivery
        $junit = '<testsuites id="" name=""><testsuite name="cancel-order.feature.spec.js" hostname="chromium" tests="1" skipped="0">' +
                 '<testcase name="取消訂單畫面 › 在訂單頁按取消" /></testsuite></testsuites>'
        $wrapper = "$DcRoot-run.ps1"
        try {
            New-DcProject -spec $spec
            (Get-Item (Join-Path $DcRoot 'TestResults/run.trx')).LastWriteTimeUtc = [DateTime]::UtcNow.AddMinutes(1)
            $r = Invoke-Dc
            Assert-Equal 2 $r.exit "前端那一層的 .feature 還沒落地卻交付得出去：$($r.stdout)"
            $g = @($r.json.problems | Where-Object code -eq 'gherkin')[0]
            Assert-Match '沒有任何 \.feature 涵蓋的區塊：第 2 個（驗收層：UI（瀏覽器））' (@($g.items) -join '|')
            Assert-True (-not ((@($g.items) -join '|') -match 'spec 的 scenario 不在 \.feature 裡')) "後端那份被要求含前端的情境：$(@($g.items) -join '|')"

            Write-DcFile 'web/tests/cancel-order.feature' $uiFeature
            Write-DcFile 'web/test-results/junit.xml' $junit
            (Get-Item (Join-Path $DcRoot 'web/test-results/junit.xml')).LastWriteTimeUtc = [DateTime]::UtcNow.AddMinutes(2)
            # 兩份結果檔：Invoke-Script 只傳得了字串，包一層在同一個行程裡用陣列叫（包裝檔放在 $DcRoot 外面，免得它比結果檔新）
            [IO.File]::WriteAllText($wrapper, "& '$($DcScript -replace "'", "''")' -FeatureId cancel-order -TestResults @('TestResults/run.trx', 'web/test-results/junit.xml') -Json`nexit `$LASTEXITCODE`n", $DcUtf8)
            Push-Location $DcRoot
            try { $r = Invoke-Script $wrapper } finally { Pop-Location }
            Assert-Equal 0 $r.exit "兩層都落地、兩套結果都給，應該交付得出去：$($r.stdout) $($r.stderr)"
        } finally {
            Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue
            Remove-Item $wrapper -Force -ErrorAction SilentlyContinue
        }
    }
}

Describe-Suite 'delivery-check / [需決定] 與既有問題（4.32.0）' {

    It-Should 'FAIL 只剩 [需決定]：算還開著的問題（要列進殘留風險），不是「FAIL 卻沒有必修」' {
        New-DcProject -review "VERDICT: FAIL`n`n## 發現`n1. [需決定] src/Orders/CancelService.cs:40 —— 已出貨的取消怎麼處理`n   會怎麼壞：x`n   選項：A. 擋下｜B. 轉退貨`n   推薦：A —— 簡單`n"
        try {
            $r = Invoke-Dc
            Assert-Equal 2 $r.exit
            Assert-True ('review-fail-without-must' -notin $r.codes) '[需決定] 沒被當成開著的問題'
            Assert-Match 'CancelService\.cs:40' (@($r.json.delivery.missing) -join ' ')
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '審核列了既有問題、known-issues.md 沒有 → 紅；寫進去 → 綠（早幾輪快照列的也要）' {
        $pass = $DcReviewPass + "`n## 既有問題`n- src/Legacy/Report.cs:12 —— 舊報表沒處理時區`n"
        New-DcProject -review $pass
        try {
            Write-DcFile 'bdd-docs/cancel-order/reviews/20261101-000000.md' "VERDICT: FAIL`n`n## 發現`n1. [必修] src/Orders/CancelService.cs:40 —— x`n`n## 既有問題`n- src/Legacy/Export.cs:3 —— 匯出沒有跳脫逗號`n"
            $r = Invoke-Dc
            Assert-Equal 2 $r.exit '既有問題沒留下來就放行了'
            Assert-True ('known-issue-missing' -in $r.codes)
            $miss = @($r.json.knownIssues.missing) -join ' '
            Assert-Match 'Report\.cs:12' $miss
            Assert-Match 'Export\.cs:3' $miss '只在早幾輪快照裡的既有問題沒被要求'

            Write-DcFile 'bdd-docs/known-issues.md' "# 既有問題`n`n- 2026-11-20 cancel-order：src/Legacy/Report.cs:12 —— 舊報表沒處理時區`n- 2026-11-20 cancel-order：src/Legacy/Export.cs:3 —— 匯出沒有跳脫逗號`n"
            $r = Invoke-Dc
            Assert-Equal 0 $r.exit "寫進去了還是紅：$($r.stdout) $($r.stderr)"
            Assert-Equal 2 @($r.json.knownIssues.required).Count
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should 'known-issues.md 也跑殘留掃描' {
        New-DcProject
        try {
            Write-DcFile 'bdd-docs/known-issues.md' "- 2026-11-20 cancel-order：src/A.cs:1 —— 通知寄給 alice@example.com 失敗`n"
            $r = Invoke-Dc
            Assert-Equal 2 $r.exit
            Assert-True ('dlp-residual' -in $r.codes) 'known-issues.md 沒被掃'
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

Describe-Suite 'delivery-check / 架構：有 c2-containers.md 時核對 spec.md 的「架構」那一行（5.0.0）' {

    $DcC2 = "# x —— C2`n## Container`n| id | 名稱 | 職責 | 技術 | 擁有的資料 | 程式位置 |`n|---|---|---|---|---|---|`n| api | API | 訂單 | .NET | 訂單 | src/ |`n"
    $DcAdr = "# ADR-0001：單體`n- 狀態：採用`n- 日期：2026-11-22`n- container：全部`n"

    It-Should '沒列「架構」那一行 → 紅；列齊了 → 綠，收據寫「架構：通過」' {
        New-DcProject
        Write-DcFile 'bdd-docs/architecture/c2-containers.md' $DcC2
        Write-DcFile 'bdd-docs/architecture/adr/0001-monolith.md' $DcAdr
        try {
            $r = Invoke-Dc
            Assert-Equal 2 $r.exit '有架構卻沒有「架構」那一行，照樣放行了'
            Assert-True ('spec-architecture-line-missing' -in $r.codes) "報了 $($r.codes -join ',')"
            Write-DcFile 'bdd-docs/cancel-order/spec.md' ($DcSpecBody + "`n- 架構：api；ADR-0001`n" + $DcDelivery)
            $r = Invoke-Dc
            Assert-Equal 0 $r.exit "列齊了還是紅：$($r.stdout) $($r.stderr)"
            Assert-Equal 'passed' $r.json.gates.architecture
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '列了被取代的 ADR → 紅' {
        New-DcProject -spec ($DcSpecBody + "`n- 架構：api；ADR-0001`n" + $DcDelivery)
        Write-DcFile 'bdd-docs/architecture/c2-containers.md' $DcC2
        Write-DcFile 'bdd-docs/architecture/adr/0001-monolith.md' ($DcAdr -replace '狀態：採用', '狀態：被 ADR-0002 取代')
        Write-DcFile 'bdd-docs/architecture/adr/0002-modules.md' ($DcAdr -replace 'ADR-0001：單體', 'ADR-0002：模組化單體')
        try {
            $r = Invoke-Dc
            Assert-Equal 2 $r.exit
            Assert-True ('spec-adr-superseded' -in $r.codes) "報了 $($r.codes -join ',')"
            Assert-True ('spec-adr-unlisted' -in $r.codes) '取代它的那一份沒列，也沒報'
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '這次改過的檔落在沒列的 container → 紅（寫「架構：無」也擋得到）；列了 → 綠' {
        # 漏列的 container，它適用的 ADR 沒有人照著寫、也沒有人照著審。「這次改了什麼」跟規範那一道用同一份。
        New-DcProject -spec ($DcSpecBody + "`n- 架構：無`n" + $DcDelivery)
        Write-DcFile 'bdd-docs/architecture/c2-containers.md' $DcC2
        Write-DcFile 'bdd-docs/architecture/adr/0001-monolith.md' $DcAdr
        Write-DcFile 'src/Orders/CancelService.cs' 'class CancelService { void Cancel() {} }'   # 這次改的，還沒 commit
        Write-DcFile 'TestResults/run.trx' (New-DcTrx @('未出貨的訂單可以取消', '已出貨的訂單不能取消'))
        try {
            $r = Invoke-Dc
            Assert-Equal 2 $r.exit "改了 api 的檔、spec.md 卻寫「架構：無」，交付出去了：$($r.stdout)"
            Assert-True ('spec-container-unlisted' -in $r.codes) "報了 $($r.codes -join ',')"
            Assert-Match 'api ← src/Orders/CancelService\.cs' (@(@($r.json.problems | Where-Object code -eq 'spec-container-unlisted')[0].items) -join ' ')
            Write-DcFile 'bdd-docs/cancel-order/spec.md' ($DcSpecBody + "`n- 架構：api；ADR-0001`n" + $DcDelivery)
            Write-DcFile 'TestResults/run.trx' (New-DcTrx @('未出貨的訂單可以取消', '已出貨的訂單不能取消'))
            $r = Invoke-Dc
            Assert-Equal 0 $r.exit "列了還是紅：$($r.stdout) $($r.stderr)"
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '架構檔也跑殘留掃描' {
        New-DcProject -spec ($DcSpecBody + "`n- 架構：api；ADR-0001`n" + $DcDelivery)
        Write-DcFile 'bdd-docs/architecture/c2-containers.md' $DcC2
        Write-DcFile 'bdd-docs/architecture/adr/0001-monolith.md' $DcAdr
        Write-DcFile 'bdd-docs/architecture/system-brief.md' "# x`n- 聯絡窗口 alice@example.com`n"
        try {
            $r = Invoke-Dc
            Assert-Equal 2 $r.exit
            Assert-True ('dlp-residual' -in $r.codes) 'architecture/ 沒被掃'
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

Describe-Suite 'delivery-check / 規範核對：每一條 MUST 都判過、SHOULD 偏離寫進交付（5.3.0）' {
    # 規範只在動手前讀一次、寫到後面就被沖淡，事後被問又認得出那一條 —— 缺的是逐條對照。reviewer 照 guideline-must.ps1 的
    # 編號逐條判，這裡核對有沒有每條都判；[建議] 引用的 SHOULD 編號要寫進交付，使用者在 ⑥ 就看得到這一版沒照哪幾條。
    $DcCoding = "# 程式碼規範`n`n## MUST`n`n- 例外不得吞掉。`n- 不得寫死連線字串。`n`n## SHOULD`n`n- 一個函式做一件事。`n"
    $DcSql = "# SQL 規範`n`n## MUST`n`n- 一律參數化。`n"
    $DcChecks = "## 規範核對`n- coding.md#M1：符合`n- coding.md#M2：不適用 —— 這次沒有連線設定`n- sql.md：不適用 —— 沒動到查詢或 schema`n"
    # 專案寫好之後才放 guidelines/：它是新檔、比結果檔新，所以結果檔的時間往後挪（不然 gherkin-check 會判過期）
    function New-DcGuidelineProject([string]$review, [string]$spec = ($DcSpecBody + $DcDelivery)) {
        New-DcProject -spec $spec -review $review
        Write-DcFile 'guidelines/coding.md' $DcCoding
        Write-DcFile 'guidelines/sql.md' $DcSql
        (Get-Item (Join-Path $DcRoot 'TestResults/run.trx')).LastWriteTimeUtc = [DateTime]::UtcNow.AddMinutes(1)
    }

    It-Should 'review.md 沒有逐條判每一條 MUST → 紅、指名缺哪幾條；補齊（sql.md 整份寫不適用）→ 綠' {
        try {
            New-DcGuidelineProject $DcReviewPass
            $r = Invoke-Dc
            Assert-Equal 2 $r.exit "沒有規範核對卻交付得出去：$($r.stdout)"
            $g = @($r.json.problems | Where-Object code -eq 'guideline-check-missing')[0]
            Assert-True ($null -ne $g) "沒有報 guideline-check-missing：$(@($r.codes) -join ',')"
            Assert-Match '沒有「## 規範核對」' $g.detail
            Assert-Match 'coding\.md#M1.*coding\.md#M2.*sql\.md#M1' (@($g.items) -join '|')

            New-DcGuidelineProject ($DcReviewPass + "`n## 規範核對`n- coding.md#M1：符合`n")
            $r = Invoke-Dc
            Assert-Equal 2 $r.exit '只判了一條也交付得出去'
            $g = @($r.json.problems | Where-Object code -eq 'guideline-check-missing')[0]
            Assert-Match '少了 2 條' $g.detail

            New-DcGuidelineProject ($DcReviewPass + "`n" + $DcChecks)
            $r = Invoke-Dc
            Assert-Equal 0 $r.exit "每條都判了，應該綠：$($r.stdout) $($r.stderr)"
            Assert-Equal 3 $r.json.guidelines.must
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '[建議] 引用的 SHOULD 編號沒寫進交付 → 紅；寫了 → 綠' {
        $review = "VERDICT: PASS`n`n## 發現`n1. [建議] src/Orders/CancelService.cs:12 —— 違反 coding.md#S1：Cancel 做了查詢、驗證、寫入三件事`n   會怎麼壞：不會壞，只是難改`n`n## 沒問題的部分`n都好。`n`n" + $DcChecks
        try {
            New-DcGuidelineProject $review
            $r = Invoke-Dc
            Assert-Equal 2 $r.exit "沒照的 SHOULD 沒寫進交付卻交付得出去：$($r.stdout)"
            Assert-Match '規範偏離：coding\.md#S1' (@($r.json.delivery.missing) -join '|')

            New-DcGuidelineProject $review ($DcSpecBody + $DcDelivery + "- 規範偏離：coding.md#S1 —— CancelService.Cancel 做了三件事，這次不拆`n")
            $r = Invoke-Dc
            Assert-Equal 0 $r.exit "寫進交付了，應該綠：$($r.stdout) $($r.stderr)"
        } finally { Remove-Item $DcRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }
}
