<#
.SYNOPSIS
Packs a clean, secret-free Dusk.Chess release for bootstrap-vps.sh, and uploads it if you name a server.

.DESCRIPTION
Takes the tracked and new source files the server needs from this checkout, plus web-dist and the two Linux programs
from the staging directory. Works in Windows PowerShell 5.1. Without -ServerIp nothing leaves this computer.

.EXAMPLE
.\deploy\vps\package-upload.ps1
Builds ..\duskchess-release-staging\duskchess-vps-bundle.tar.gz and stops.

.EXAMPLE
.\deploy\vps\package-upload.ps1 -ServerIp 203.0.113.10 -Domain duskchess.com -ContractId <64-hex>
Builds it, uploads it with scp and prints the one ssh command that sets up the server.
#>
[CmdletBinding()]
param(
    [string]$ServerIp,
    [string]$Domain,
    [string]$ContractId,
    [string]$StagingDir,
    [string]$SshUser = 'root'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
if (-not $StagingDir) { $StagingDir = Join-Path $repo '..\duskchess-release-staging' }
$StagingDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($StagingDir)

# ---------------------------------------------------------------- the request

if ($Domain -and $Domain -cnotmatch '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$') {
    throw '-Domain must be a lowercase host name such as duskchess.com, without https:// or a path.'
}
if ($ContractId -and $ContractId -cnotmatch '^[0-9a-f]{64}$') {
    throw '-ContractId must be exactly 64 lowercase hex characters, without 0x.'
}
if ($SshUser -cnotmatch '^[a-z_][a-z0-9_-]*$') { throw '-SshUser is not a valid Linux user name.' }
$address = $null
if ($ServerIp) {
    if (-not [Net.IPAddress]::TryParse($ServerIp, [ref]$address)) { throw '-ServerIp must be an IP address.' }
    if (-not $Domain -or -not $ContractId) { throw '-ServerIp also needs -Domain and -ContractId for the setup command.' }
}

$programs = 'duskchess-referee-signer', 'duskchess-chain-helper'
$required = @($programs | ForEach-Object { "linux-amd64\$_" }) +
    'web-dist\index.html', 'web-dist\recover.html', 'web-dist\drivers\chess_escrow_p1_driver.wasm'
$missing = @($required | Where-Object { -not (Test-Path -LiteralPath (Join-Path $StagingDir $_) -PathType Leaf) })
if ($missing) { throw "Missing in ${StagingDir}: $($missing -join ', '). Build the release first." }

# The one that ships with Windows. Another tar on PATH may read C:\ as a host name.
$tar = Join-Path $env:SystemRoot 'System32\tar.exe'
foreach ($tool in @($tar, 'git') + @(if ($ServerIp) { 'scp' })) {
    if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) { throw "$tool is not installed." }
}

# ---------------------------------------------------------------- the bundle

# Everything else in the repository stays here: other apps, tests, crates, history and anything Git ignores.
$sources = 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'LICENSE', 'packages', 'services',
    'contracts/chess-escrow/artifacts', 'deploy/vps'
$listed = @(& git -C $repo -c core.quotepath=off ls-files --cached --others --exclude-standard -- $sources)
if ($LASTEXITCODE -ne 0) { throw 'git could not list the source files.' }
# A file deleted but not committed is still listed.
$files = @($listed | Sort-Object -Unique | Where-Object {
        $_ -notmatch '(^|/)(test|tests)/' -and (Test-Path -LiteralPath (Join-Path $repo $_) -PathType Leaf) })
if ($files.Count -lt 20) { throw "Only $($files.Count) source files found in $repo." }

$forbidden = '(^|/)(\.git|node_modules|target|phase0-spike)(/|$)|(^|/)\.env($|\.(?!example$))|\.(env|key|pem|seed|p12|dump|age|gz)$|\.journal\.json'
$work = Join-Path ([IO.Path]::GetTempPath()) ('duskchess-bundle-' + [Guid]::NewGuid().ToString('N'))
$bundle = Join-Path $work 'duskchess-bundle'
$archive = Join-Path $StagingDir 'duskchess-vps-bundle.tar.gz'
$utf8 = New-Object Text.UTF8Encoding $false

try {
    [void](New-Item -ItemType Directory -Force -Path (Join-Path $bundle 'app'), (Join-Path $bundle 'linux-amd64'))
    foreach ($file in $files) {
        $source = Join-Path $repo $file
        $target = Join-Path (Join-Path $bundle 'app') $file
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target))
        if ($file -like '*.wasm') {
            [IO.File]::Copy($source, $target)
        } else {
            # Git for Windows may have checked these out with CRLF, which breaks Bash and systemd.
            [IO.File]::WriteAllText($target, [IO.File]::ReadAllText($source, $utf8).Replace("`r`n", "`n"), $utf8)
        }
    }
    foreach ($program in $programs) {
        [IO.File]::Copy((Join-Path $StagingDir "linux-amd64\$program"), (Join-Path $bundle "linux-amd64\$program"))
    }
    Copy-Item -LiteralPath (Join-Path $StagingDir 'web-dist') -Destination (Join-Path $bundle 'web-dist') -Recurse

    $manifest = Get-Content -Raw -LiteralPath (Join-Path $bundle 'app\contracts\chess-escrow\artifacts\manifest.json') | ConvertFrom-Json
    $driver = $manifest.'chess_escrow_data_driver.wasm'.sha256
    foreach ($copy in 'app\contracts\chess-escrow\artifacts\chess_escrow_data_driver.wasm', 'web-dist\drivers\chess_escrow_p1_driver.wasm') {
        $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $bundle $copy)).Hash
        if ($actual -ne $driver) { throw "$copy does not match manifest.json." }
    }

    $entries = @(Get-ChildItem -LiteralPath $bundle -Recurse -Force -File | ForEach-Object {
            $_.FullName.Substring($bundle.Length + 1).Replace('\', '/') } | Sort-Object)
    $sums = foreach ($entry in $entries) {
        '{0}  {1}' -f (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $bundle $entry)).Hash.ToLowerInvariant(), $entry
    }
    [IO.File]::WriteAllText((Join-Path $bundle 'SHA256SUMS'), (($sums -join "`n") + "`n"), $utf8)

    # Finish it next to the target, so a failed run never leaves a half-written bundle there.
    $draft = Join-Path $work 'bundle.tar.gz'
    & $tar -czf $draft -C $work 'duskchess-bundle'
    if ($LASTEXITCODE -ne 0) { throw 'tar could not write the bundle.' }

    # Check the archive itself, not the directory it came from.
    $packed = @(& $tar -tzf $draft)
    if ($LASTEXITCODE -ne 0) { throw 'tar could not read the bundle back.' }
    $packedFiles = @($packed | Where-Object { $_ -notmatch '/$' } | ForEach-Object { $_ -replace '^duskchess-bundle/', '' } | Sort-Object)
    $bad = @($packedFiles | Where-Object { $_ -match $forbidden })
    if ($bad) { throw "The bundle must not contain: $($bad -join ', ')" }
    $difference = @(Compare-Object -CaseSensitive @($entries + 'SHA256SUMS' | Sort-Object) $packedFiles)
    if ($difference) { throw "The bundle is incomplete: $($difference.InputObject -join ', ')" }

    Move-Item -LiteralPath $draft -Destination $archive -Force
    $usesContract = $ContractId -and @(Get-ChildItem -LiteralPath (Join-Path $bundle 'web-dist\assets') -Filter '*.js' |
            Select-String -SimpleMatch -Pattern $ContractId -List).Count -gt 0
} finally {
    if (Test-Path -LiteralPath $work) { Remove-Item -LiteralPath $work -Recurse -Force }
}

$size = '{0:N1} MB' -f ((Get-Item -LiteralPath $archive).Length / 1MB)
Write-Host "Bundle ready: $archive ($($packedFiles.Count) files, $size)"
Write-Host "SHA-256: $((Get-FileHash -Algorithm SHA256 -LiteralPath $archive).Hash.ToLowerInvariant())"
$changed = @(& git -C $repo status --porcelain -- $sources)
if ($changed) { Write-Warning "$($changed.Count) source files have uncommitted changes. The bundle contains them as they are now." }
if ($ContractId -and -not $usesContract) {
    Write-Warning ("web-dist was not built for contract $ContractId, so `$DUSK play will not work in the browser. " +
        'Set VITE_ESCROW_CONTRACT_ID, run pnpm --filter @duskchess/web run build, copy apps\web\dist to web-dist and run this again.')
}

# ---------------------------------------------------------------- the upload

$name = 'duskchess-vps-bundle.tar.gz'
$sudo = if ($SshUser -eq 'root') { '' } else { 'sudo ' }
$domainText = if ($Domain) { $Domain } else { '<domain>' }
$contractText = if ($ContractId) { $ContractId } else { '<64-hex>' }
$serverText = if ($ServerIp) { $ServerIp } else { '<server-ip>' }
$remote = "${sudo}rm -rf /root/duskchess-bundle && ${sudo}tar -xzf $name -C /root && " +
    "${sudo}bash /root/duskchess-bundle/app/deploy/vps/bootstrap-vps.sh --domain $domainText --contract-id $contractText"
$command = "ssh -t $SshUser@$serverText `"$remote`""

if ($ServerIp) {
    $scpHost = if ($address.AddressFamily -eq 'InterNetworkV6') { "[$ServerIp]" } else { $ServerIp }
    Write-Host "Uploading to $SshUser@$ServerIp"
    & scp $archive "${SshUser}@${scpHost}:$name"
    if ($LASTEXITCODE -ne 0) { throw 'scp could not upload the bundle.' }
    Write-Host "`nUploaded. Now set up the server with this one command:`n"
} else {
    Write-Host "`nNothing was uploaded. Add -ServerIp, -Domain and -ContractId to upload it. The setup command will be:`n"
}
Write-Host $command
