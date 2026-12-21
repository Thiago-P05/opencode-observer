# Run from PowerShell on the workstation. The server must already be provisioned.
param([string]$Vps = $env:OBSERVER_VPS)
$ErrorActionPreference = 'Stop'
Push-Location $PSScriptRoot
$archive = Join-Path $env:TEMP ("observer-" + [guid]::NewGuid() + ".tgz")
try {
    $files = @(Get-ChildItem -File -Filter '*.js' | ForEach-Object { $_.Name })
    tar.exe -czf $archive package.json deploy-supervised.sh @files
    if ($LASTEXITCODE) { throw "No se pudo preparar la actualización" }
    $dst = ".local/state/opencode-observer/rollout-" + [guid]::NewGuid().ToString("N")
    if (-not $Vps) { throw "Definí OBSERVER_VPS o pasá -Vps, por ejemplo usuario@host-tailscale" }
    $vps = $Vps
    ssh -o ConnectTimeout=10 $vps "umask 077; mkdir ~/$dst"
    if ($LASTEXITCODE) { throw "No se pudo crear el directorio de preparación" }
    scp -o ConnectTimeout=10 $archive "${vps}:$dst/update.tgz"
    if ($LASTEXITCODE) { throw "Falló la transferencia. El servicio no se modificó." }
    ssh -o ConnectTimeout=10 $vps "cd ~/$dst && tar xzf update.tgz && bash deploy-supervised.sh"
    if ($LASTEXITCODE) { throw "No se confirmó la actualización. Revisá el estado del servicio." }
} finally {
    Remove-Item -LiteralPath $archive -ErrorAction SilentlyContinue
    Pop-Location
}