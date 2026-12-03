# Punto de control posterior a una tarea. Es lo mismo que ejecuta el hook PostTaskExec, y puede
# ejecutarse a mano cuando una tarea se completa fuera del mecanismo nativo de Specs.
#   1. git diff --check (si hay repositorio)    2. formato de Specs    3. validación (con caché)
# Uso: powershell -File scripts\punto-control.ps1 [-Forzar] [-SinE2E]
param([switch]$Forzar, [switch]$SinE2E)
. "$PSScriptRoot\lib\comun.ps1"
# Git escribe avisos (por ejemplo, de fin de línea) en stderr; no deben interrumpir el punto de control.
# El resultado se decide por el código de salida de cada comando.
$ErrorActionPreference = "Continue"

$fallos = 0
if ((Get-Command git -ErrorAction SilentlyContinue) -and (Test-Path (Join-Path $script:BtcRaiz ".git"))) {
  git diff --check *> $null; $a = $LASTEXITCODE
  git diff --cached --check *> $null; $b = $LASTEXITCODE
  if ($a -or $b) { Write-Output "FALLA git diff --check: espacios o marcadores de conflicto"; $fallos++ } else { Write-Output "OK    git diff --check" }
} else { Write-Output "OMIT  git diff --check (sin repositorio Git)" }

& "$PSScriptRoot\verificar-specs.ps1"
if ($LASTEXITCODE -ne 0) { $fallos++ }

$params = @{}
if ($Forzar) { $params.Forzar = $true }
if ($SinE2E) { $params.SinE2E = $true }
& "$PSScriptRoot\validar.ps1" @params | Select-Object -Last 1 | ForEach-Object { Write-Output $_ }
if ($LASTEXITCODE -ne 0) { $fallos++ }

Write-BtcRegistro "puntos-control.jsonl" @{ fallos = $fallos }
exit $(if ($fallos) { 1 } else { 0 })
