$ErrorActionPreference = 'Stop'
$runtime = $PSScriptRoot
$root = Split-Path -Parent $runtime
$modules = Join-Path $runtime 'node_modules'
$vite = Join-Path $modules 'vite\bin\vite.js'
if (!(Test-Path -LiteralPath $vite)) {
    throw 'Preview dependencies are missing. See README.md for installation.'
}
$link = Join-Path $root 'node_modules'
if (!(Test-Path -LiteralPath $link)) {
    New-Item -ItemType Junction -Path $link -Target $modules | Out-Null
}
Set-Location -LiteralPath $root
& node $vite --config (Join-Path $runtime 'vite.config.mjs') --configLoader runner
if ($LASTEXITCODE -ne 0) { throw 'Preview server exited with an error.' }

