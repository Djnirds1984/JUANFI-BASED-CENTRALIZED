# Builds the AirCoins Cafe Client - the Windows pisonet agent - with nothing but
# what Windows already ships:
#
#   powershell -ExecutionPolicy Bypass -File .\cafe-client\build.ps1
#
# Output:
#   dist\Aircoins_cafeclient.exe         the agent, handed out by /api/cafe/agent/download
#   dist\Aircoins_cafeclient-Setup.exe   the installer, when installer\Program.cs exists
#   dist\version.txt                     what the panel's manifest reports
#
# There is no project file and no SDK to install: csc.exe comes with .NET Framework
# 4.x, which is part of every Windows 10/11 box, so a cafe PC can rebuild the agent
# itself if it ever has to.
param(
    [string]$OutDir = "$PSScriptRoot\dist",
    [string]$ExeName = "Aircoins_cafeclient.exe",
    [string]$InstallerName = "Aircoins_cafeclient-Setup.exe",
    [switch]$SkipInstaller
)

$ErrorActionPreference = 'Stop'

$csc = @(
    "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe",
    "$env:WINDIR\Microsoft.NET\Framework\v4.0.30319\csc.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1

if (-not $csc) {
    Write-Host 'No .NET Framework 4.x compiler found (csc.exe). Install the .NET Framework 4.8 developer pack.' -ForegroundColor Red
    exit 1
}

# One source of truth for the version: the constant the agent reports about itself
# on every heartbeat. The installer and the panel manifest both read version.txt,
# which is written from this line.
$configSource = Join-Path $PSScriptRoot 'src\Config.cs'
$found = Select-String -Path $configSource -Pattern 'public const string Version = "([^"]+)"' | Select-Object -First 1
if (-not $found) {
    Write-Host "Could not find 'public const string Version' in $configSource" -ForegroundColor Red
    exit 1
}
$version = $found.Matches[0].Groups[1].Value

$sources = @(Get-ChildItem -Path "$PSScriptRoot\src" -Filter *.cs | ForEach-Object { $_.FullName })
if ($sources.Count -eq 0) {
    Write-Host "No sources under $PSScriptRoot\src" -ForegroundColor Red
    exit 1
}

$refs = @(
    '/r:System.dll',
    '/r:System.Core.dll',
    '/r:System.Drawing.dll',
    '/r:System.Windows.Forms.dll'
)

function Compile([string]$out, [string[]]$files, [string[]]$extra) {
    Write-Host ("compiling {0} files -> {1}" -f $files.Count, $out)
    & $csc /nologo /target:winexe /platform:anycpu /optimize+ /warn:3 /out:"$out" $refs $extra $files
    if ($LASTEXITCODE -ne 0) {
        Write-Host "build failed: $out" -ForegroundColor Red
        exit $LASTEXITCODE
    }
}

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$agentPath = Join-Path $OutDir $ExeName
Compile $agentPath $sources @()

$agent = Get-Item $agentPath
$sha = (Get-FileHash -Path $agent.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
$builtAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')

# Read by src/services/agentRelease.ts and by the installer, so both can answer
# "what exactly is on offer" without running the exe.
Set-Content -Path (Join-Path $OutDir 'version.txt') -Encoding ASCII -Value @(
    "version=$version",
    "sha256=$sha",
    "size=$($agent.Length)",
    "builtAt=$builtAt"
)

Write-Host ("built {0}  {1:N0} bytes  v{2}" -f $agent.Name, $agent.Length, $version) -ForegroundColor Green

# The installer embeds the agent and version.txt, so a single setup.exe carries
# everything a cafe PC needs.
$installerDir = Join-Path $PSScriptRoot 'installer'
$installerSource = Join-Path $installerDir 'Program.cs'
if (-not $SkipInstaller -and (Test-Path $installerSource)) {
    $installerFiles = @(Get-ChildItem -Path $installerDir -Filter *.cs | ForEach-Object { $_.FullName })
    $extra = @(
        "/resource:$agentPath,Payload.exe",
        "/resource:$(Join-Path $OutDir 'version.txt'),Version.txt"
    )
    $manifestFile = Join-Path $installerDir 'app.manifest'
    if (Test-Path $manifestFile) { $extra += "/win32manifest:$manifestFile" }

    $setupPath = Join-Path $OutDir $InstallerName
    Compile $setupPath $installerFiles $extra
    $setup = Get-Item $setupPath
    Write-Host ("built {0}  {1:N0} bytes" -f $setup.Name, $setup.Length) -ForegroundColor Green
}
elseif (-not $SkipInstaller) {
    Write-Host "skipped installer: $installerSource not found" -ForegroundColor Yellow
}
