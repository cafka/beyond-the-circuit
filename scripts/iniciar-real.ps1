# Levanta la aplicación en modo REAL (Gemini) con la política y el diario de presupuesto autorizados.
# La clave se lee de la variable de entorno GEMINI_API_KEY; nunca se escribe en archivos ni registros.
param([string]$Config = "pruebas-reales\config-real.json", [switch]$Diagnostico)
# -Diagnostico registra prompts y respuestas completas en logs/ (solo con el servidor en 127.0.0.1).
$ErrorActionPreference = "Stop"
$raiz = Split-Path -Parent $PSScriptRoot
Set-Location $raiz
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { $env:PATH = (Join-Path $raiz ".tools\node") + ";" + $env:PATH }
if (-not $env:GEMINI_API_KEY) { $env:GEMINI_API_KEY = [Environment]::GetEnvironmentVariable("GEMINI_API_KEY", "User") }
if (-not $env:GEMINI_API_KEY) { throw "Falta GEMINI_API_KEY en el entorno." }
$env:PROVEEDOR = "real"
if ($Diagnostico) { $env:BTC_DIAGNOSTICO = "1" }
$env:BTC_CONFIG = (Resolve-Path $Config).Path
npm run build
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
npm run start -w @btc/server
