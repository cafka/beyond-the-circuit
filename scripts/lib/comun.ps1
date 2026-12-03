# Funciones comunes de los scripts de Beyond the Circuit. Se carga con: . "$PSScriptRoot\lib\comun.ps1"
# No contiene secretos ni realiza llamadas a servicios externos.

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

function Get-BtcRaiz {
  # La raíz es la carpeta que contiene package.json con "name": "beyond-the-circuit".
  $d = $PSScriptRoot
  while ($d) {
    $pj = Join-Path $d "package.json"
    if ((Test-Path $pj) -and ((Get-Content $pj -Raw) -match '"name"\s*:\s*"beyond-the-circuit"')) { return $d }
    $padre = Split-Path -Parent $d
    if ($padre -eq $d) { break }
    $d = $padre
  }
  throw "No se encontró la raíz del proyecto (package.json de beyond-the-circuit)."
}

$script:BtcRaiz = Get-BtcRaiz
Set-Location $script:BtcRaiz

function Set-BtcNode {
  # Usa Node.js del sistema si existe (>= 22); si no, la copia portátil de .tools\node.
  $sistema = Get-Command node -ErrorAction SilentlyContinue
  $portatil = Join-Path $script:BtcRaiz ".tools\node"
  if ($sistema -and -not $sistema.Source.StartsWith($portatil, [StringComparison]::OrdinalIgnoreCase)) {
    $mayor = [int](((& node --version) -replace '^v', '').Split('.')[0])
    if ($mayor -ge 22) { return "sistema $(& node --version)" }
  }
  if (Test-Path (Join-Path $portatil "node.exe")) {
    if (-not ($env:PATH -split ';' | Where-Object { $_ -eq $portatil })) { $env:PATH = "$portatil;$env:PATH" }
    return "portátil $(& (Join-Path $portatil 'node.exe') --version)"
  }
  return $null
}

function Get-BtcDirLogs([string]$sub = "") {
  $d = Join-Path $script:BtcRaiz ("logs" + $(if ($sub) { "\$sub" } else { "" }))
  if (-not (Test-Path $d)) { New-Item -ItemType Directory -Force $d | Out-Null }
  return $d
}

function Enter-BtcCandado([string]$nombre) {
  # Evita ejecuciones concurrentes. Devuelve $false si otro proceso vivo tiene el candado.
  $dir = Get-BtcDirLogs "locks"
  $archivo = Join-Path $dir "$nombre.lock"
  if (Test-Path $archivo) {
    $pidPrevio = [int]((Get-Content $archivo -Raw) -replace '\D', '0')
    if ($pidPrevio -and (Get-Process -Id $pidPrevio -ErrorAction SilentlyContinue)) { return $false }
  }
  Set-Content -Path $archivo -Value $PID -NoNewline
  return $true
}

function Exit-BtcCandado([string]$nombre) {
  $archivo = Join-Path (Get-BtcDirLogs "locks") "$nombre.lock"
  if ((Test-Path $archivo) -and ((Get-Content $archivo -Raw).Trim() -eq "$PID")) { Remove-Item $archivo -Force }
}

function Write-BtcRegistro([string]$archivo, [hashtable]$datos) {
  # Agrega una línea JSON a logs/<archivo>. Nunca registra variables de entorno ni secretos.
  $datos["ts"] = (Get-Date).ToUniversalTime().ToString("o")
  $linea = ($datos | ConvertTo-Json -Compress -Depth 5)
  Add-Content -Path (Join-Path (Get-BtcDirLogs) $archivo) -Value $linea -Encoding utf8
}

function Invoke-BtcComando([string]$comando, [string]$salida) {
  # Ejecuta un comando, espera a que termine y devuelve código de salida y duración.
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $env:CI = "1"; $env:FORCE_COLOR = "0"; $env:NO_COLOR = "1"
  cmd /d /c "$comando 2>&1" | Out-File -FilePath $salida -Encoding utf8
  $codigo = $LASTEXITCODE
  $sw.Stop()
  return [pscustomobject]@{ codigo = $codigo; ms = [int]$sw.ElapsedMilliseconds }
}

function Get-BtcHuella {
  # Huella del código y la configuración que afectan las pruebas (sin node_modules ni dist).
  $raiz = $script:BtcRaiz
  $archivos = @(Get-ChildItem (Join-Path $raiz "packages") -Recurse -File |
      Where-Object { $_.FullName -notmatch '\\(node_modules|dist)\\' })
  foreach ($f in @("package.json", "package-lock.json", "tsconfig.base.json")) {
    $p = Join-Path $raiz $f
    if (Test-Path $p) { $archivos += Get-Item $p }
  }
  $sha = [Security.Cryptography.SHA256]::Create()
  $lineas = $archivos | Sort-Object FullName | ForEach-Object {
    $h = [BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($_.FullName))) -replace '-', ''
    "$($_.FullName.Substring($raiz.Length + 1))=$h"
  }
  return ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes(($lineas -join "`n")))) -replace '-', '').Substring(0, 16)
}
