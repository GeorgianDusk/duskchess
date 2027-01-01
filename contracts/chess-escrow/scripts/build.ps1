param([switch]$SkipSpikeSync)
$ErrorActionPreference = 'Stop'
Set-Location "$PSScriptRoot/.."
function Invoke-Checked {
    param($Program, [Parameter(ValueFromRemainingArguments)]$Arguments)
    & $Program @Arguments
    if ($LASTEXITCODE) { throw "$Program failed with code $LASTEXITCODE" }
}

$repoRoot = (Resolve-Path '../..').Path
$cargoHome = if ($env:CARGO_HOME) { $env:CARGO_HOME } else { Join-Path $env:USERPROFILE '.cargo' }
$rustupHome = if ($env:RUSTUP_HOME) { $env:RUSTUP_HOME } else { Join-Path $env:USERPROFILE '.rustup' }
# rustc applies --remap-path-prefix with LAST match winning: put broad USERPROFILE first,
# and more-specific repo/cargo/rustup prefixes after so no local desktop/workspace paths survive.
$remapFlags = @(
    "--remap-path-prefix=$($env:USERPROFILE)=/home",
    "--remap-path-prefix=$cargoHome=/cargo",
    "--remap-path-prefix=$rustupHome=/rustup",
    "--remap-path-prefix=$repoRoot=/duskchess"
)
$sep = [char]0x1f

Remove-Item Env:RUSTFLAGS -ErrorAction SilentlyContinue
$env:CARGO_TARGET_DIR = 'target/contract'
$env:CARGO_ENCODED_RUSTFLAGS = (@('-C', 'link-args=-zstack-size=65536') + $remapFlags) -join $sep
Invoke-Checked cargo build --locked --release --features contract --target wasm32-unknown-unknown

$env:CARGO_TARGET_DIR = 'target/data-driver'
$env:CARGO_ENCODED_RUSTFLAGS = $remapFlags -join $sep
Invoke-Checked cargo build --locked --release --features data-driver-js --target wasm32-unknown-unknown
Remove-Item Env:CARGO_ENCODED_RUSTFLAGS -ErrorAction SilentlyContinue

New-Item -ItemType Directory -Force artifacts | Out-Null
wsl.exe -d Ubuntu-24.04 -- wasm-opt -Oz --strip-debug target/contract/wasm32-unknown-unknown/release/chess_escrow.wasm -o artifacts/chess_escrow.opt.wasm
if ($LASTEXITCODE) { throw "wasm-opt failed" }
Copy-Item target/data-driver/wasm32-unknown-unknown/release/chess_escrow.wasm artifacts/chess_escrow_data_driver.wasm -Force

# Hard fail if any local host username, profile path, or desktop/workspace folder leaks into either WASM.
$forbidden = @(
    $env:USERPROFILE,
    $env:USERNAME,
    '/home\',
    '\home\',
    'Desktop',
    'Vibe Coding'
) | Where-Object { $_ -and $_.Length -ge 3 } | Select-Object -Unique
foreach ($name in 'chess_escrow.opt.wasm','chess_escrow_data_driver.wasm') {
    $bytes = [System.IO.File]::ReadAllBytes((Resolve-Path "artifacts/$name").Path)
    $ascii = [System.Text.Encoding]::ASCII.GetString($bytes)
    foreach ($needle in $forbidden) {
        if ($ascii.IndexOf($needle, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
            throw "Local host path fragment '$needle' leaked into artifacts/$name"
        }
    }
}

# Sync the Phase 1 compiled driver into apps/web static assets (never overwriting archived Phase 0 spike).
$webPublicDir = Resolve-Path '..\..\apps\web\public' -ErrorAction SilentlyContinue
if ($webPublicDir -and -not $SkipSpikeSync) {
    $dstDir = Join-Path $webPublicDir.Path 'drivers'
    New-Item -ItemType Directory -Force -Path $dstDir | Out-Null
    Copy-Item 'artifacts/chess_escrow_data_driver.wasm' (Join-Path $dstDir 'chess_escrow_p1_driver.wasm') -Force
}

$rustcVersion = (& rustc --version).Trim()
$wasmOptVersion = (wsl.exe -d Ubuntu-24.04 -- wasm-opt --version).Trim()

$manifest = [ordered]@{
    toolchain = [ordered]@{
        rustc = $rustcVersion
        wasm_opt = $wasmOptVersion
    }
}
foreach ($name in 'chess_escrow.opt.wasm','chess_escrow_data_driver.wasm') {
    $file = Get-Item "artifacts/$name"
    $manifest[$name] = [ordered]@{ bytes = $file.Length; sha256 = (Get-FileHash $file).Hash.ToLowerInvariant() }
}
$manifest | ConvertTo-Json -Depth 4 | Set-Content artifacts/manifest.json -Encoding ascii
Get-Content artifacts/manifest.json
