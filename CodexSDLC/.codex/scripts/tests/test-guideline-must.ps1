# test-guideline-must.ps1
# guideline-must.ps1 是「逐條對照」的編號來源：reviewer 照它寫規範核對、implementer 照它自查、delivery-check 照同一份
# （lib/guidelines.ps1）核對有沒有每條都判。編號錯了或漏了條目，核對就跟著錯 —— 而且 delivery-check 照樣會說「都判過」。
# 最危險的是把規範漏掉（該列的沒列，那一條就沒有人逐條看）與把說明當成規範（每次都要判一條不是規範的東西）。

$GmScript = (Resolve-Path '.codex/scripts/guideline-must.ps1').Path
$GmRoot   = Join-Path ([IO.Path]::GetTempPath()) 'codex-guideline-must-tests'
$GmUtf8   = [Text.UTF8Encoding]::new($false)

function Write-GmFile([string]$rel, [string]$text) {
    $p = Join-Path $GmRoot $rel
    New-Item -ItemType Directory -Path (Split-Path $p -Parent) -Force | Out-Null
    [IO.File]::WriteAllText($p, $text, $GmUtf8)
}

function Invoke-Gm([hashtable]$extra = @{}) {
    New-Item -ItemType Directory -Path $GmRoot -Force | Out-Null
    Push-Location $GmRoot
    try {
        $p = @{ Json = $true }
        foreach ($k in $extra.Keys) { $p[$k] = $extra[$k] }
        $r = Invoke-Script $GmScript -Params $p
        $r | Add-Member -NotePropertyName json -NotePropertyValue $(try { $r.stdout | ConvertFrom-Json } catch { $null })
        return $r
    } finally { Pop-Location }
}

Describe-Suite 'guideline-must / 條文與編號' {

    It-Should '編號照位置：MUST 那幾節是 #M，其餘（SHOULD、沒標的標題、開頭沒標題的）是 #S；續行與程式碼區塊不算條目' {
        Remove-Item $GmRoot -Recurse -Force -ErrorAction SilentlyContinue
        $fence = '```'
        Write-GmFile 'guidelines/coding.md' @"
# 程式碼規範

- 開頭沒標題的一條

## 這裡不管的事

- 縮排 —— formatter 的事

## MUST

- **例外不得吞掉。** 要嘛處理、要嘛往上拋
  續行不算條目
1. 編號清單也算一條

$fence
- 程式碼區塊裡的不算
$fence

## SHOULD

- 一個函式做一件事

## 其他

- 沒標 MUST／SHOULD 的標題當 SHOULD
"@
        try {
            $r = Invoke-Gm
            Assert-Equal 0 $r.exit "stderr: $($r.stderr)"
            $c = @($r.json.files)[0]
            Assert-Equal 'coding.md' $c.file
            Assert-Equal 'coding.md#M1|coding.md#M2' (@($c.must | ForEach-Object { $_.id }) -join '|')
            Assert-Equal '例外不得吞掉。 要嘛處理、要嘛往上拋' @($c.must)[0].text
            Assert-Equal '開頭沒標題的一條|一個函式做一件事|沒標 MUST／SHOULD 的標題當 SHOULD' (@($c.should | ForEach-Object { $_.text }) -join '|')
            Assert-Equal 'coding.md#S3' @($c.should)[2].id
            Assert-Equal 0 @($c.excluded).Count '「這裡不管的事」底下的說明被當成寫錯地方的規範'
        } finally { Remove-Item $GmRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '固定檔名照領域、其他檔名每次讀、README 不算；-FeatureId 加上 spec.md 列的元件規範（檔頭不算條文）' {
        Remove-Item $GmRoot -Recurse -Force -ErrorAction SilentlyContinue
        Write-GmFile 'guidelines/README.md' "# 說明`n`n- 這不是規範`n"
        Write-GmFile 'guidelines/security.md' "## MUST`n`n- 密碼一律雜湊`n"
        Write-GmFile 'guidelines/sql.md' "## MUST`n`n- 一律參數化`n"
        Write-GmFile 'guidelines/coding.md' "## MUST`n`n- 例外不得吞掉`n"
        Write-GmFile 'guidelines/components/kafka.md' "---`napplies-when:`n  dependencies: [spring-kafka]`n---`n## MUST`n`n- producer 一律 acks=all`n"
        Write-GmFile 'guidelines/components/redis.md' "---`napplies-when:`n  dependencies: [redis]`n---`n## MUST`n`n- key 要有 TTL`n"
        Write-GmFile 'bdd-docs/cancel-order/spec.md' "# cancel-order —— 取消訂單`n`n- 元件規範：kafka.md —— 依賴 spring-kafka`n"
        try {
            $r = Invoke-Gm
            Assert-Equal 'coding.md|sql.md|security.md' (@($r.json.files | ForEach-Object { $_.file }) -join '|') '固定檔名在前、其他檔名在後，README 不算，元件規範要 -FeatureId 才列'
            Assert-Equal 'always|conditional|always' (@($r.json.files | ForEach-Object { $_.category }) -join '|')
            $r = Invoke-Gm @{ FeatureId = 'cancel-order' }
            Assert-Equal 'coding.md|sql.md|security.md|components/kafka.md' (@($r.json.files | ForEach-Object { $_.file }) -join '|') 'spec 沒列的 redis.md 不該出現'
            $k = @($r.json.files)[3]
            Assert-Equal 'component' $k.category
            Assert-Equal 'components/kafka.md#M1' (@($k.must | ForEach-Object { $_.id }) -join '|') '檔頭被當成條文，或元件規範的編號少了 components/'
        } finally { Remove-Item $GmRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '「這裡不管的事」底下像規範的條目、標【強制】卻不在 MUST 底下的，都列出來' {
        Remove-Item $GmRoot -Recurse -Force -ErrorAction SilentlyContinue
        Write-GmFile 'guidelines/coding.md' "## SHOULD`n`n- 【強制】類別名稱用 PascalCase`n`n## 這裡不管的事`n`n- 縮排 —— formatter 的事`n- 所有對外 API 必須記錄稽核日誌`n"
        try {
            $r = Invoke-Gm
            $c = @($r.json.files)[0]
            Assert-Equal 1 @($c.excluded).Count
            Assert-Equal 8 @($c.excluded)[0].line
            Assert-Equal 'coding.md#S1' (@($c.must_tag_outside) -join '|')
            Push-Location $GmRoot
            try { $t = Invoke-Script $GmScript } finally { Pop-Location }
            Assert-Match '第 8 行寫在「這裡不管的事」底下' $t.stdout
            Assert-Match 'coding\.md#S1 標了強制' $t.stdout
        } finally { Remove-Item $GmRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '沒有 guidelines/ → exit 0、沒有檔；-FeatureId 找不到 spec.md → exit 1' {
        Remove-Item $GmRoot -Recurse -Force -ErrorAction SilentlyContinue
        try {
            $r = Invoke-Gm
            Assert-Equal 0 $r.exit
            Assert-True (-not $r.json.guidelines) '沒有 guidelines/ 卻說有'
            Assert-Equal 0 @($r.json.files).Count
            $r = Invoke-Gm @{ FeatureId = 'no-such-feature' }
            Assert-Equal 1 $r.exit
        } finally { Remove-Item $GmRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }
}
