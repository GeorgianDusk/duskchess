param(
    [Parameter(Mandatory = $true)]
    [string]$Address,
    [int]$DeployNonce = 1,
    [int]$GasLimit = 20000000
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
Set-Location $repo

$keyPath = Join-Path $env:USERPROFILE '.duskchess\referee-testnet.key'
if (-not (Test-Path $keyPath)) {
    throw "Referee key not found at $keyPath"
}

$env:DUSKCHESS_REFEREE_KEY_FILE = $keyPath
$refereePk = (cargo run --quiet --manifest-path "$repo\crates\referee-signer\Cargo.toml" -- pubkey).Trim()
if (-not $refereePk) { throw "Could not read referee public key" }

$initHex = (node "$repo\scripts\prepare-phase0-deploy.mjs" --referee-pk $refereePk --deploy-nonce $DeployNonce --init-hex-only).Trim()
if ($initHex.Length -ne 464 -or $initHex -notmatch '^[0-9a-f]{464}$') {
    throw "Unexpected init-args length ($($initHex.Length)); refusing to deploy."
}

Write-Host "Referee PK  : $refereePk"
Write-Host "Deployer    : $Address"
Write-Host "Init args   : 232 bytes (464 hex chars, verified)"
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
