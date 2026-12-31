# Обработчик ссылок mpvpip://play?url=<адрес>&start=<секунды>&ref=<страница>&title=<название>&list=<номера роликов YouTube через запятую>&q=<серия>&qt=<её название>&qv=<качества>...&pos=<какая открыта>
# Их открывает кнопка «mpv» на видео в браузере. Windows запускает этот файл невидимо (conhost --headless).
# Принимаются только ссылки http/https: чужой сайт не может передать mpv свои параметры.
param([string]$Link)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Web

$config = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'config.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$query = [System.Web.HttpUtility]::ParseQueryString(([uri]$Link).Query)

function Test-Web([string]$u) { $u -match '^https?://' }

$url = $query['url']
if (-not (Test-Web $url)) { exit }

# Kodik (animelib и др.): плеер часто начинает с 360p, а на сервере есть лучше.
# Открываем лучшее, а все найденные качества передаём в Prism — их переключает меню «Качество» (Alt+Q).
$kodik = '/(\d{3,4})\.mp4:hls:manifest\.m3u8'
$kodikVariants = @()
if ($url -match $kodik) {
    $playing = $Matches[1]
    foreach ($q in '1080', '720', '480', '360') {
        $candidate = $url -replace $kodik, "/$q.mp4:hls:manifest.m3u8"
        $ok = $q -eq $playing
        if (-not $ok) {
            try {
                Invoke-WebRequest -Uri $candidate -Method Head -UseBasicParsing -TimeoutSec 4 | Out-Null
                $ok = $true
            } catch { }
        }
        if ($ok) { $kodikVariants += $q }
    }
    if ($kodikVariants) { $url = $url -replace $kodik, "/$($kodikVariants[0]).mp4:hls:manifest.m3u8" }
}

$mpvArgs = @($config.args)
$catalogReady = $false
$kodikCatalog = $url -match $kodik -and (Test-Web $query['ref']) -and ([uri]$query['ref']).Host -match '(^|\.)kodik(player|film|play|cdn)?\.(com|info|cc|biz|net|tv)$'
if ((Test-Web $query['ref']) -and (([uri]$query['ref']).Host -match '(^|\.)animelib\.org$' -or $kodikCatalog)) {
    try {
        $text = $null
        if ($query['catalog'] -match '^[a-zA-Z0-9_-]{1,28500}$') {
            $b64 = $query['catalog'].Replace('-', '+').Replace('_', '/')
            $bytes = [Convert]::FromBase64String($b64.PadRight(4 * [math]::Ceiling($b64.Length / 4), '='))
            $gzip = [IO.Compression.GZipStream]::new([IO.MemoryStream]::new($bytes), [IO.Compression.CompressionMode]::Decompress)
            $reader = [IO.StreamReader]::new($gzip)
            try {
                $buf = New-Object char[] 1048577
                $n = $reader.ReadBlock($buf, 0, $buf.Length)
                if ($n -lt $buf.Length) { $text = [string]::new($buf, 0, $n) }
            } finally { $reader.Dispose() }
        } elseif ($query['catalogId'] -match '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$') {
            $downloads = (New-Object -ComObject Shell.Application).Namespace('shell:Downloads').Self.Path
            $src = Join-Path $downloads "prism-animelib-$($query['catalogId']).json"
            for ($i = 0; $i -lt 40 -and !(Test-Path -LiteralPath $src); $i++) { Start-Sleep -Milliseconds 150 }
            if ((Get-Item -LiteralPath $src).Length -le 1048576) { $text = [IO.File]::ReadAllText($src) }
        }
        if ($text -and $text.TrimStart().StartsWith('[')) {
            if ($kodikCatalog) {
                # The quality probe above can change the initial playlist URL.
                $entries = $text | ConvertFrom-Json
                $entry = $entries[0]
                if ($entry.url -ne $query['url']) { throw 'Unexpected Kodik entry' }
                $entry.url = $url
                foreach ($v in $entry.versions) {
                    if ($v.url -eq $query['url']) {
                        $v.url = $url
                        $v | Add-Member -NotePropertyName variants -NotePropertyValue ($kodikVariants -join '/') -Force
                    } elseif (!$v.variants) {
                        $v | Add-Member -NotePropertyName variants -NotePropertyValue ([regex]::Match($v.url, $kodik).Groups[1].Value) -Force
                    }
                }
                $text = ConvertTo-Json -InputObject @($entry) -Compress -Depth 6
            }
            $id = [guid]::NewGuid().ToString('N')
            [IO.File]::WriteAllText((Join-Path $env:TEMP "prism-versions-$id.json"), $text)
            $seriesMode = $kodikCatalog -and $entry.series -and $entry.series.Count -gt 1
            if ($seriesMode) {
                $mpvArgs += "--script-opts-append=kodik-series=$id"
            } else {
                $mpvArgs += "--script-opts-append=animelib-catalog=$id"
            }
            $catalogReady = $true
        }
    } catch { Write-Verbose "AnimeLib: $_" }
}
if (Test-Web $query['ref']) { $mpvArgs += "--referrer=$($query['ref'])" }

# Время и название относятся только к первому ролику.
$firstArgs = @()
$sub = $query['sub']
# --sub-files-append принимает один адрес; не интерпретируем его как список файлов.
if (!$catalogReady -and (Test-Web $sub) -and [uri]::IsWellFormedUriString($sub, [UriKind]::Absolute)) {
    $firstArgs += "--sub-files-append=$sub"
}
$start = 0.0
if ([double]::TryParse($query['start'], [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$start) -and $start -gt 1) {
    $firstArgs += '--start=' + $start.ToString('0.0', [Globalization.CultureInfo]::InvariantCulture)
}
$title = "$($query['title'])".Trim()
if ($title) {
    if ($title.Length -gt 200) { $title = $title.Substring(0, 200) }
    $firstArgs += "--force-media-title=$title"
}
if ($kodikVariants.Count -gt 1) { $firstArgs += "--script-opts-append=stream-quality-variants=$($kodikVariants -join '/')" }

# Очередь YouTube: list=<номер>,<номер>,... — берём только настоящие номера роликов (11 знаков).
$queue = @("$($query['list'])" -split ',' | Where-Object { $_ -match '^[\w-]{11}$' } | Select-Object -Unique -First 500)
# Все серии (AnimeLIB): q=<адрес> и qt=<название> парами, pos — номер открытой сейчас (с нуля).
$items = @($query.GetValues('q') | Where-Object { $_ } | Select-Object -First 100)
$itemTitles = @($query.GetValues('qt'))
# qv — какие ещё качества есть у серии (2160/1080/720…): их переключает меню «Качество» в Prism.
$itemVariants = @($query.GetValues('qv'))
function Get-VariantArgs([int]$i) {
    $v = "$($itemVariants[$i])"
    if ($v -match '^\d{3,4}(/\d{3,4}){1,9}$') { "--script-opts-append=stream-quality-variants=$v" }
}
$pos = 0
$useItems = $items.Count -gt 1 -and [int]::TryParse("$($query['pos'])", [ref]$pos) -and $pos -ge 0 -and $pos -lt $items.Count -and
    -not ($items | Where-Object { -not (Test-Web $_) })
if ($queue.Count -gt 1 -and ([uri]$url).Host -match '(^|\.)youtube\.com$') {
    # --{ ... --} — настройки только для первого ролика; остальные идут следом в плейлист.
    $mpvArgs += @('--{') + $firstArgs + $url + '--}'
    $mpvArgs += $queue | Select-Object -Skip 1 | ForEach-Object { "https://www.youtube.com/watch?v=$_" }
} elseif ($useItems) {
    # Время и название из firstArgs — только у открытой серии, плейлист начинается с неё.
    $mpvArgs += "--playlist-start=$pos"
    for ($i = 0; $i -lt $items.Count; $i++) {
        if ($i -eq $pos) {
            $mpvArgs += @('--{') + $firstArgs + @(Get-VariantArgs $i) + $items[$i] + '--}'
            continue
        }
        $t = "$($itemTitles[$i])".Trim()
        if ($t.Length -gt 200) { $t = $t.Substring(0, 200) }
        $mpvArgs += @('--{') + $(if ($t) { "--force-media-title=$t" }) + @(Get-VariantArgs $i) + $items[$i] + '--}'
    }
} else {
    $mpvArgs += $firstArgs + '--', $url
}

# Кавычки для командной строки Windows (кавычки внутри значений экранируем).
$line = ($mpvArgs | ForEach-Object { '"' + ($_ -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"' }) -join ' '
$player = Start-Process -FilePath $config.mpv -ArgumentList $line -PassThru
if ($seriesMode -and $query['bridge'] -match '^\d{5}$' -and $query['session'] -cmatch '^[0-9a-f]{64}$') {
    $script = Join-Path $PSScriptRoot 'kodik_bridge.py'
    $python = Get-Command python.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($python -and (Test-Path -LiteralPath $script)) {
        $env:PRISM_MAILBOX = $query['session']
        try {
            Start-Process -WindowStyle Hidden -FilePath $python.Source -ArgumentList "-I `"$script`" $($query['bridge']) $id $($player.Id)"
        } finally { Remove-Item Env:PRISM_MAILBOX }
    }
}
