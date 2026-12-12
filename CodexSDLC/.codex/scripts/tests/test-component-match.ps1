# test-component-match.ps1
# 元件規範的路由全靠這支：檔頭解析錯 → 那份規範永遠沒人讀；-Changed 判錯 → 碰到 Kafka 卻沒人照 Kafka 標準寫、也沒人照它審，
# 而測試照樣全綠。最危險的是「該紅的時候綠」，每一種都要有一條必紅的案例；反過來，專案本來就用 Kafka、
# 這次只動了 pom.xml 的別的套件，不能紅（每次都紅的檢查，很快就沒人看）。

$CmScript = (Resolve-Path '.codex/scripts/component-match.ps1').Path
$CmRoot   = Join-Path ([IO.Path]::GetTempPath()) 'codex-component-match-tests'
$CmUtf8   = [Text.UTF8Encoding]::new($false)

$CmKafka = @'
---
applies-when:
  dependencies: [spring-kafka, Confluent.Kafka*, kafkajs]   # 套件名
  paths: ["**/messaging/**"]
  keywords: [kafka, topic]
---
## MUST
- topic 命名 {domain}.{event}.v{n}
'@

$CmPom = @'
<project>
  <dependencies>
    <dependency>
      <groupId>org.springframework.kafka</groupId>
      <artifactId>spring-kafka</artifactId>
    </dependency>
  </dependencies>
</project>
'@

function Write-CmFile([string]$rel, [string]$text) {
    $p = Join-Path $CmRoot $rel
    New-Item -ItemType Directory -Path (Split-Path $p -Parent) -Force | Out-Null
    [IO.File]::WriteAllText($p, $text, $CmUtf8)
}

function Invoke-CmGit([string[]]$a, [string]$dir = $CmRoot) { & git -C $dir -c user.email=t@t -c user.name=t -c commit.gpgsign=false @a 2>$null | Out-Null }

# 一個用了 Kafka 的專案：kafka.md、pom.xml（spring-kafka）、messaging/ 底下一個檔、一份 spec.md，已 commit。
function New-CmProject([string]$spec = "# f1 —— 訂單事件`n", [switch]$NoGit, [switch]$NoComponents) {
    Remove-Item $CmRoot -Recurse -Force -ErrorAction SilentlyContinue
    if (-not $NoComponents) { Write-CmFile 'guidelines/components/kafka.md' $CmKafka }
    Write-CmFile 'svc/pom.xml' $CmPom
    Write-CmFile 'svc/src/messaging/OrderPublisher.java' 'class OrderPublisher {}'
    Write-CmFile 'svc/src/orders/OrderService.java' 'class OrderService {}'
    Write-CmFile 'bdd-docs/f1/spec.md' $spec
    if (-not $NoGit) { Invoke-CmGit @('init', '-q'); Invoke-CmGit @('add', '-A'); Invoke-CmGit @('commit', '-q', '-m', 'base') }
}

function Invoke-Cm([hashtable]$p = @{}) {
    Push-Location $CmRoot
    try {
        $p['Json'] = $true
        $r = Invoke-Script $CmScript -Params $p
        $r | Add-Member -NotePropertyName json -NotePropertyValue $(try { $r.stdout | ConvertFrom-Json } catch { $null })
        return $r
    } finally { Pop-Location }
}
function Invoke-CmChanged { return Invoke-Cm @{ Changed = $true; FeatureId = 'f1' } }

Describe-Suite 'component-match / 檔頭：寫壞的那份要報出來（否則永遠沒人讀，而且沒有症狀）' {

    It-Should '合法的檔頭 → -Validate exit 0' {
        New-CmProject -NoGit
        try {
            $r = Invoke-Cm @{ Validate = $true }
            Assert-Equal 0 $r.exit "stdout: $($r.stdout) stderr: $($r.stderr)"
            Assert-Equal 1 $r.json.count
            Assert-Equal 0 @($r.json.invalid).Count
        } finally { Remove-Item $CmRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '沒有檔頭、不認得的 key、全是空的、不是一行清單、檔名大寫 → 每一份都報' {
        New-CmProject -NoGit
        Write-CmFile 'guidelines/components/no-header.md' "## MUST`n- x`n"
        Write-CmFile 'guidelines/components/unknown-key.md' "---`napplies-when:`n  libraries: [x]`n---`n## MUST`n- x`n"
        Write-CmFile 'guidelines/components/empty.md' "---`napplies-when:`n  dependencies: []`n---`n## MUST`n- x`n"
        Write-CmFile 'guidelines/components/not-list.md' "---`napplies-when:`n  dependencies: spring-kafka`n---`n## MUST`n- x`n"
        Write-CmFile 'guidelines/components/Redis.md' "---`napplies-when:`n  keywords: [redis]`n---`n## MUST`n- x`n"
        try {
            $r = Invoke-Cm @{ Validate = $true }
            Assert-Equal 2 $r.exit "寫壞的檔頭被放過了：$($r.stdout)"
            $bad = @($r.json.invalid | ForEach-Object { $_.name })
            foreach ($n in 'no-header.md', 'unknown-key.md', 'empty.md', 'not-list.md', 'Redis.md') { Assert-True ($n -in $bad) "$n 沒被報出來：$($bad -join ',')" }
            Assert-True ('kafka.md' -notin $bad) '合法的那份被誤報'
        } finally { Remove-Item $CmRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

Describe-Suite 'component-match / 盤點：這個專案已經用到哪幾份' {

    It-Should 'pom.xml 有 spring-kafka、messaging/ 有檔 → used，附依賴與命中的檔；沒用到的 → used=false' {
        New-CmProject -NoGit
        Write-CmFile 'guidelines/components/redis.md' "---`napplies-when:`n  dependencies: [StackExchange.Redis]`n  keywords: [redis, 快取]`n---`n## MUST`n- x`n"
        try {
            $r = Invoke-Cm
            Assert-Equal 0 $r.exit "stderr: $($r.stderr)"
            $k = @($r.json.components | Where-Object name -eq 'kafka.md')[0]
            Assert-True $k.used 'spring-kafka 沒被認出來'
            Assert-Match 'spring-kafka' (@($k.dependencies | ForEach-Object { "$($_.name)@$($_.file)" }) -join ' ')
            Assert-Equal 1 $k.file_count
            Assert-Equal 'guidelines/components/kafka.md' $k.path '收據要給相對路徑'
            $rd = @($r.json.components | Where-Object name -eq 'redis.md')[0]
            Assert-True (-not $rd.used) '沒用到的元件被判成用到'
            Assert-Match '快取' (@($rd.keywords) -join ' ')
        } finally { Remove-Item $CmRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '.csproj、build.gradle、package.json 的依賴都認得；註解掉的不算' {
        New-CmProject -NoGit
        Remove-Item (Join-Path $CmRoot 'svc/pom.xml'); Remove-Item (Join-Path $CmRoot 'svc/src/messaging') -Recurse
        foreach ($case in @(
            @{ f = 'a/A.csproj';     t = '<Project><ItemGroup><PackageReference Include="Confluent.Kafka" Version="2.3.0" /></ItemGroup></Project>' },
            @{ f = 'b/build.gradle'; t = "dependencies {`n  implementation 'org.springframework.kafka:spring-kafka:3.1.0'`n}" },
            @{ f = 'c/package.json'; t = '{ "dependencies": { "kafkajs": "^2.2.4" } }' })) {
            Remove-Item (Join-Path $CmRoot 'a'), (Join-Path $CmRoot 'b'), (Join-Path $CmRoot 'c') -Recurse -Force -ErrorAction SilentlyContinue
            Write-CmFile $case.f $case.t
            $r = Invoke-Cm
            Assert-True (@($r.json.components)[0].used) "$($case.f) 的依賴沒被認出來：$($r.stdout)"
        }
        Remove-Item (Join-Path $CmRoot 'c') -Recurse -Force
        Write-CmFile 'a/A.csproj' '<Project><ItemGroup><!-- <PackageReference Include="Confluent.Kafka" Version="2.3.0" /> --></ItemGroup></Project>'
        try {
            $r = Invoke-Cm
            Assert-True (-not @($r.json.components)[0].used) '註解掉的 PackageReference 被當成現況'
        } finally { Remove-Item $CmRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '沒有 guidelines/components/ → exit 0、空清單' {
        New-CmProject -NoGit -NoComponents
        try {
            $r = Invoke-Cm
            Assert-Equal 0 $r.exit
            Assert-Equal 0 @($r.json.components).Count
        } finally { Remove-Item $CmRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

Describe-Suite 'component-match / -Changed：碰到了卻沒列，必紅' {

    It-Should '改到 messaging/ 底下的檔、spec.md 沒有那一行 → exit 2；列了 → exit 0' {
        New-CmProject
        Write-CmFile 'svc/src/messaging/OrderPublisher.java' 'class OrderPublisher { void publish() {} }'
        try {
            $r = Invoke-CmChanged
            Assert-Equal 2 $r.exit "碰到 Kafka 卻沒列，沒擋：$($r.stdout)"
            Assert-True ('kafka.md' -in @($r.json.unlisted))
            Assert-Match 'messaging/OrderPublisher\.java' (@(@($r.json.touched)[0].files) -join ' ')

            Write-CmFile 'bdd-docs/f1/spec.md' "# f1 —— 訂單事件`n`n- 元件規範：guidelines/components/kafka.md（改到 OrderPublisher）`n"
            $r = Invoke-CmChanged
            Assert-Equal 0 $r.exit "列了還是紅：$($r.stdout)"
        } finally { Remove-Item $CmRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '寫了「元件規範：無」但碰到了 → 照樣紅（「無」是判斷，不是豁免）' {
        New-CmProject -spec "# f1`n`n- 元件規範：無`n"
        Write-CmFile 'svc/src/messaging/New.java' 'class New {}'   # 未追蹤的新檔也算
        try {
            $r = Invoke-CmChanged
            Assert-Equal 2 $r.exit "stdout: $($r.stdout)"
            Assert-True $r.json.has_line
        } finally { Remove-Item $CmRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should 'manifest 新增一個元件的套件 → 碰到；專案本來就有 Kafka、這次只加別的套件 → 沒碰到' {
        New-CmProject
        try {
            Write-CmFile 'svc/pom.xml' ($CmPom -replace '  </dependencies>', "    <dependency><artifactId>jackson-databind</artifactId></dependency>`n  </dependencies>")
            $r = Invoke-CmChanged
            Assert-Equal 0 $r.exit "只加了 jackson 卻被判成碰到 Kafka：$($r.stdout)"
            Assert-Equal 0 @($r.json.touched).Count

            Write-CmFile 'svc/package.json' '{ "dependencies": { "kafkajs": "^2.2.4" } }'
            $r = Invoke-CmChanged
            Assert-Equal 2 $r.exit "新加了 kafkajs 沒被認出來：$($r.stdout)"
            Assert-Match 'kafkajs' (@(@($r.json.touched)[0].dependencies | ForEach-Object { $_.name }) -join ' ')
        } finally { Remove-Item $CmRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '同一行改版本號（git 算成一刪一增）不算新加；名字只是前綴（spring-kafka-test）也不算' {
        New-CmProject
        Write-CmFile 'svc/build.gradle' "dependencies {`n  implementation 'org.springframework.kafka:spring-kafka:3.1.0'`n}`n"
        Invoke-CmGit @('add', '-A'); Invoke-CmGit @('commit', '-q', '-m', 'gradle')
        try {
            Write-CmFile 'svc/build.gradle' "dependencies {`n  implementation 'org.springframework.kafka:spring-kafka:3.2.0'`n  testImplementation 'org.example:spring-kafka-test:1.0'`n}`n"
            $r = Invoke-CmChanged
            Assert-Equal 0 $r.exit "升版號被當成新引進 Kafka：$($r.stdout)"
        } finally { Remove-Item $CmRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should 'spec.md 列了不存在的檔 → exit 2（listed_missing）' {
        New-CmProject -spec "# f1`n`n- 元件規範：guidelines/components/kafak.md`n"
        try {
            $r = Invoke-CmChanged
            Assert-Equal 2 $r.exit
            Assert-True ('kafak.md' -in @($r.json.listed_missing))
        } finally { Remove-Item $CmRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should 'bdd-docs/ 與 guidelines/ 的改動不算碰到元件' {
        New-CmProject
        Write-CmFile 'guidelines/components/kafka.md' ($CmKafka -replace '"\*\*/messaging/\*\*"', '"**/*.md"')
        Write-CmFile 'bdd-docs/f1/notes.md' 'x'
        try {
            $r = Invoke-CmChanged
            Assert-Equal 0 $r.exit "改規範本身被當成碰到元件：$($r.stdout)"
        } finally { Remove-Item $CmRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '前後端兩個 repo：巢狀 repo 裡的改動也比對' {
        New-CmProject -NoGit
        $be = Join-Path $CmRoot 'svc'
        Invoke-CmGit @('init', '-q') $be; Invoke-CmGit @('add', '-A') $be; Invoke-CmGit @('commit', '-q', '-m', 'base') $be
        Write-CmFile 'svc/src/messaging/New.java' 'class New {}'
        try {
            $r = Invoke-CmChanged
            Assert-Equal 2 $r.exit "巢狀 repo 的改動沒被比對：$($r.stdout)"
            Assert-Match 'svc/src/messaging/New\.java' (@(@($r.json.touched)[0].files) -join ' ')
        } finally { Remove-Item $CmRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It-Should '不是 git → exit 0、git=false（判不出改過哪些檔，不能假紅）' {
        New-CmProject -NoGit
        try {
            $r = Invoke-CmChanged
            Assert-Equal 0 $r.exit
            Assert-True (-not $r.json.git)
        } finally { Remove-Item $CmRoot -Recurse -Force -ErrorAction SilentlyContinue }
    }
}
