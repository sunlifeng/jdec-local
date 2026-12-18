# Downloads all 4 decompiler engine jars into engines/.
#
# Sources:
#   Vineflower — GitHub release (prebuilt jar)
#   CFR         — GitHub release (prebuilt jar)
#   Procyon     — GitHub release, with JitPack fallback
#   Fernflower  — JetBrains IntelliJ repository (prebuilt, no build needed)
#
# Note: Fernflower has no official standalone release jar. The IntelliJ-distributed
# engine jar works standalone via -cp + ConsoleDecompiler main class. We pin to
# build 243.28141.41 (IntelliJ 2024.3, compiled with Java 17) for broad JDK compatibility.
# If your JDK is newer (21+), you can use a newer build from:
#   https://jetbrains.com/intellij-repository/releases/com/jetbrains/intellij/java/java-decompiler-engine/

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSCommandPath
$enginesDir = Join-Path $root '..\engines'
New-Item -ItemType Directory -Force -Path $enginesDir | Out-Null

function Download($url, $out, $label, [switch]$Insecure) {
    if (Test-Path $out) {
        $size = (Get-Item $out).Length
        if ($size -gt 100000) { Write-Host "$label already downloaded ($size bytes), skipping"; return $true }
    }
    Write-Host "Downloading $label -> $out"
    $curlArgs = @('-L', '--retry', '3', '--connect-timeout', '30', '-o', $out, $url)
    if ($Insecure) { $curlArgs = @('-k') + $curlArgs }
    & curl.exe @curlArgs 2>&1 | Out-Null
    $size = (Get-Item $out -ErrorAction SilentlyContinue).Length
    if ($size -gt 100000) { Write-Host "  $size bytes"; return $true }
    Write-Warning "  download failed or too small ($size bytes)"
    return $false
}

$ok = $true

# Vineflower 1.12.0
$ok = $ok -and (Download 'https://github.com/Vineflower/vineflower/releases/download/1.12.0/vineflower-1.12.0.jar' `
    (Join-Path $enginesDir 'vineflower-1.12.0.jar') 'Vineflower 1.12.0' -Insecure)

# CFR 0.152
$ok = $ok -and (Download 'https://github.com/leibnitz27/cfr/releases/download/0.152/cfr-0.152.jar' `
    (Join-Path $enginesDir 'cfr-0.152.jar') 'CFR 0.152' -Insecure)

# Procyon 0.6.0 — GitHub release primary, JitPack fallback
$procyonJar = Join-Path $enginesDir 'procyon-decompiler-0.6.0.jar'
$ok = $ok -and (Download 'https://github.com/mstrobel/procyon/releases/download/v0.6.0/procyon-decompiler-0.6.0.jar' `
    $procyonJar 'Procyon 0.6.0' -Insecure)
if (-not (Test-Path $procyonJar) -or (Get-Item $procyonJar).Length -lt 100000) {
    Write-Host "GitHub failed for Procyon, trying JitPack..."
    $ok = $ok -and (Download 'https://jitpack.io/com/github/mstrobel/procyon/procyon-decompiler/v0.6.0/procyon-decompiler-v0.6.0.jar' `
        $procyonJar 'Procyon 0.6.0 (JitPack)' -Insecure)
}

# Fernflower (IntelliJ 2024.3 build, Java 17 compatible)
$ok = $ok -and (Download 'https://jetbrains.com/intellij-repository/releases/com/jetbrains/intellij/java/java-decompiler-engine/243.28141.41/java-decompiler-engine-243.28141.41.jar' `
    (Join-Path $enginesDir 'fernflower.jar') 'Fernflower (IntelliJ 243.28141.41)' -Insecure)

Write-Host "`nEngines installed in $enginesDir :"
Get-ChildItem $enginesDir -Filter *.jar -ErrorAction SilentlyContinue | ForEach-Object {
    Write-Host ("  {0,-35} {1}KB" -f $_.Name, [math]::Round($_.Length/1KB))
}

if (-not $ok) { Write-Warning "`nSome engines failed to download. See messages above." }
