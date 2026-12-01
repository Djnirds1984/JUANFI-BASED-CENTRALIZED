# Runs the agent's own checks on this PC - no panel, no router, no coin slot.
#
#   powershell -ExecutionPolicy Bypass -File .\cafe-client\selftest.ps1
#
# The agent is a windows executable, so it cannot print into this console: it
# writes a report file and this script shows it. Exit code 0 means every check
# passed, 2 means at least one did not, and 1 means it never ran (a build error,
# or an exe an antivirus quarantined between the build and the run).
param(
    [switch]$SkipBuild,
    [string]$Report = "$env:TEMP\aircoins-selftest.txt"
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$exe = Join-Path $root 'dist\Aircoins_cafeclient.exe'

if (-not $SkipBuild) {
    & (Join-Path $root 'build.ps1') -SkipInstaller
    if ($LASTEXITCODE -ne 0) {
        Write-Host 'build failed, nothing to test' -ForegroundColor Red
        exit 1
    }
}

if (-not (Test-Path $exe)) {
    Write-Host "missing $exe - run build.ps1 first, or drop -SkipBuild" -ForegroundColor Red
    exit 1
}

if (Test-Path $Report) { Remove-Item $Report -Force }

$process = Start-Process -FilePath $exe -ArgumentList @('--selftest', $Report) -Wait -PassThru -WindowStyle Hidden
$code = $process.ExitCode

if (Test-Path $Report) {
    Get-Content $Report | ForEach-Object {
        if ($_ -match '^FAIL') { Write-Host $_ -ForegroundColor Red }
        elseif ($_ -match '^RESULT') { Write-Host $_ -ForegroundColor $(if ($_ -match 'PASS') { 'Green' } else { 'Red' }) }
        else { Write-Host $_ }
    }
}
else {
    Write-Host "the agent wrote no report to $Report (exit $code)" -ForegroundColor Red
}

if ($code -eq 0) {
    Write-Host 'selftest passed' -ForegroundColor Green
}
else {
    Write-Host "selftest failed (exit $code)" -ForegroundColor Red
}

exit $code
