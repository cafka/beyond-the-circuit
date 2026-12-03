# Prepara y verifica el entorno: raíz, Node.js (sistema o portátil), dependencias, Git y Specs.
# Uso: powershell -File scripts\entorno.ps1 [-Rapido]
# Salida: una línea por comprobación. Código 0 si todo está bien, 1 si falta algo obligatorio.
param([switch]$Rapido)
. "$PSScriptRoot\lib\comun.ps1"

$fallos = 0
$lineas = New-Object System.Collections.Generic.List[string]
function Ok([string]$t) { $lineas.Add("OK    $t") }
function Aviso([string]$t) { $lineas.Add("AVISO $t") }
function Falla([string]$t) { $lineas.Add("FALLA $t"); $script:fallos++ }

$node = Set-BtcNode
if ($node) { Ok "Node.js $node" } else { Falla "Node.js >= 22 no disponible (ni del sistema ni en .tools\node)" }

if (Get-Command npm -ErrorAction SilentlyContinue) { Ok "npm $(& npm --version 2>$null)" } else { Falla "npm no disponible" }

$lock = Join-Path $script:BtcRaiz "package-lock.json"
$instalado = Join-Path $script:BtcRaiz "node_modules\.package-lock.json"
if (-not (Test-Path $instalado)) { Falla "dependencias sin instalar: ejecutar npm install" }
elseif ((Get-Item $lock).LastWriteTime -gt (Get-Item $instalado).LastWriteTime.AddSeconds(5)) { Aviso "package-lock.json es más nuevo que node_modules: conviene npm install" }
else { Ok "dependencias instaladas" }

if (-not $Rapido -and $node) {
  $r = Invoke-BtcComando "npm ls --depth=0 --workspaces" (Join-Path (Get-BtcDirLogs "validacion") "npm-ls.txt")
  if ($r.codigo -eq 0) { Ok "npm ls sin dependencias faltantes" } else { Falla "npm ls informa dependencias faltantes o inválidas (logs\validacion\npm-ls.txt)" }
}

if (Get-Command git -ErrorAction SilentlyContinue) {
  if (Test-Path (Join-Path $script:BtcRaiz ".git")) { Ok "Git: repositorio presente" } else { Aviso "Git: el proyecto no es un repositorio (publicar.ps1 no podrá ejecutarse)" }
} else { Aviso "Git no disponible en PATH" }

$clave = [bool]([Environment]::GetEnvironmentVariable("GEMINI_API_KEY", "Process") -or [Environment]::GetEnvironmentVariable("GEMINI_API_KEY", "User"))
if ($clave) { Ok "GEMINI_API_KEY presente (valor no leído)" } else { Aviso "GEMINI_API_KEY ausente: solo modo simulado" }

& "$PSScriptRoot\verificar-specs.ps1" -Silencioso
if ($LASTEXITCODE -eq 0) { Ok "Specs con formato válido" } else { Falla "Specs con formato inválido (ejecutar scripts\verificar-specs.ps1)" }

$lineas | ForEach-Object { Write-Output $_ }
exit $(if ($fallos -gt 0) { 1 } else { 0 })
