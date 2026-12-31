param(
    [string]$Address = $env:DUSK_DEPLOY_ADDRESS,
    [int]$DeployNonce = 3,
    [int]$GasLimit = 25000000,
    [switch]$DryRun,
    [UInt64]$MaxStakeDusk = 0,
    [UInt64]$MaxTotalLockedDusk = 0
)

$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($Address)) {
    throw 'Supply -Address or set $env:DUSK_DEPLOY_ADDRESS. Usage: .\scripts\deploy-phase1.ps1 -DryRun -Address <public-account>'
}
$Address = $Address.Trim()
$repo = Split-Path -Parent $PSScriptRoot
Set-Location $repo

$signerBin = Join-Path $repo 'crates\referee-signer\target\release\duskchess-referee-signer.exe'
$keyDir = Join-Path $env:USERPROFILE '.duskchess'
$keyPath = Join-Path $keyDir 'referee-phase1-testnet.key'
if ($DryRun -and -not (Test-Path $keyPath)) {
    # A clean checkout can check the ABI offline without generating any secrets.
    $fixture = Get-Content -Raw 'crates/referee-signer/tests/fixtures/funded.json' | ConvertFrom-Json
    $refereePk = $fixture.status.referee_pk
    $keyPath = '[DryRun] public test fixture only'
} else {
    if (-not (Test-Path $signerBin)) {
        throw "Release signer binary not found at $signerBin. Run: cargo build --release --manifest-path crates/referee-signer/Cargo.toml"
    }
    if (-not (Test-Path $keyPath)) {
        New-Item -Force -ItemType Directory -Path $keyDir | Out-Null
        Write-Host "Generating fresh Phase 1 referee key & v2 journal at $keyPath ..."
        & $signerBin keygen --out $keyPath | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Failed to generate Phase 1 referee key" }
    }
    $previousKey = $env:DUSKCHESS_REFEREE_KEY_FILE
    try {
        $env:DUSKCHESS_REFEREE_KEY_FILE = $keyPath
        $refereePk = & $signerBin pubkey
        if ($LASTEXITCODE -ne 0) { throw "Could not read Phase 1 referee public key" }
    } finally {
        $env:DUSKCHESS_REFEREE_KEY_FILE = $previousKey
    }
}
if (-not $refereePk) { throw "Could not read Phase 1 referee public key" }

$prepOptions = @()
if ($DryRun) { $prepOptions += '--offline' }
$initHex = node "$repo\scripts\prepare-phase1-deploy.mjs" --referee-pk $refereePk `
    --deploy-nonce $DeployNonce --max-stake-dusk $MaxStakeDusk `
    --max-total-locked-dusk $MaxTotalLockedDusk --init-hex-only @prepOptions
if ($LASTEXITCODE -ne 0) { throw "Phase 1 init preparation failed" }
if ($initHex.Length -ne 496 -or $initHex -notmatch '^[0-9a-f]{496}$') {
    throw "Unexpected init-args length ($($initHex.Length)); refusing to deploy."
}

Write-Host "=== DuskChess Phase 1 Contract Deploy (paged recovery) ==="
Write-Host "Caps (DUSK) : player=$MaxStakeDusk, global=$MaxTotalLockedDusk (0 = uncapped)"
Write-Host "Referee Key : $keyPath"
Write-Host "Referee PK  : $refereePk"
Write-Host "Deployer    : $Address"
Write-Host "Timing      : 360 / 360 / 180 / 2160 blocks (1h join / 7.5h settlement)"
Write-Host "Deploy Nonce: $DeployNonce"
Write-Host "Init Args   : 248 bytes (496 hex chars, verified)"

if ($DryRun) {
    Write-Host ""
    Write-Host "[DryRun] Offline. Skipped node check and broadcast."
    exit 0
}

Write-Host ""
Write-Host "Deploying chess_escrow.opt.wasm to Dusk Testnet (dusk:2)..."
Write-Host ""

& rusk-wallet --network testnet contract-deploy `
    --address $Address `
    --code "contracts/chess-escrow/artifacts/chess_escrow.opt.wasm" `
    --init-args $initHex `
    --deploy-nonce $DeployNonce `
    --gas-limit $GasLimit

if ($LASTEXITCODE -ne 0) {
    exit $LASTEXITCODE
}
