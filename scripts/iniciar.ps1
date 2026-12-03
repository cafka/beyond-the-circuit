# Compila el frontend y levanta la aplicación en http://localhost:3000 (modo simulado por defecto).
# Usa Node.js del sistema; si no está instalado, usa la copia portátil en .tools\node.
$ErrorActionPreference = "Stop"
$raiz = Split-Path -Parent $PSScriptRoot
Set-Location $raiz
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  $portatil = Join-Path $raiz ".tools\node"
  if (-not (Test-Path (Join-Path $portatil "node.exe"))) { throw "Node.js no está instalado (se requiere la versión 22 o posterior)." }
  $env:PATH = "$portatil;$env:PATH"
}
if (-not (Test-Path (Join-Path $raiz "node_modules"))) { npm install }
npm run build
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
npm run start -w @btc/server
