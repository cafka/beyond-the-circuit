# Despliegue local: detiene de forma segura el servidor anterior de Beyond the Circuit, inicia el
# servidor actualizado con los scripts existentes (que compilan el frontend) y comprueba HTTP.
# - Solo detiene procesos node cuya línea de comandos pertenece a este proyecto.
# - No toca data\ (registro presupuestario) ni logs\.
# - Modos separados: simulado (scripts\iniciar.ps1), real y diagnostico (scripts\iniciar-real.ps1).
# Uso: powershell -File scripts\desplegar-local.ps1 -Modo simulado|real|diagnostico [-Puerto 3000]
param([ValidateSet("simulado", "real", "diagnostico")][string]$Modo = "simulado", [int]$Puerto = 3000)
. "$PSScriptRoot\lib\comun.ps1"

if (-not (Enter-BtcCandado "desplegar")) { Write-Output "OCUPADO: otro despliegue está en curso."; exit 0 }
try {
  $raiz = $script:BtcRaiz
  $raizUrl = $raiz.Replace('\', '/')
  $propios = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
      $c = $_.CommandLine
      $c -and ($c.Contains($raiz) -or $c.Contains($raizUrl)) -and ($c -match 'src[\\/]main\.ts|@btc/server')
    })
  $enPuerto = @(Get-NetTCPConnection -LocalPort $Puerto -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)
  $ajenos = $enPuerto | Where-Object { $_ -notin $propios.ProcessId }
  if ($ajenos) { Write-Output "NO DESPLEGADO: el puerto $Puerto lo usa un proceso ajeno al proyecto (pid $($ajenos -join ','))."; exit 1 }
  foreach ($p in $propios) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
  for ($i = 0; $i -lt 20 -and (Get-NetTCPConnection -LocalPort $Puerto -State Listen -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 500 }
  if ($propios) { Write-Output "Detenido servidor anterior ($($propios.Count) proceso(s) del proyecto)." }

  $dirSrv = Get-BtcDirLogs "servidor"
  $script = if ($Modo -eq "simulado") { "scripts\iniciar.ps1" } else { "scripts\iniciar-real.ps1" }
  $args_ = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $script)
  if ($Modo -eq "diagnostico") { $args_ += "-Diagnostico" }
  $env:PORT = "$Puerto"; $env:HOST = "127.0.0.1"
  # Modos separados: ninguna variable de un modo anterior se hereda al siguiente.
  $env:BTC_DIAGNOSTICO = $null
  if ($Modo -eq "simulado") { $env:PROVEEDOR = "simulado"; $env:BTC_CONFIG = $null }
  Start-Process -FilePath "powershell.exe" -ArgumentList $args_ -WorkingDirectory $raiz -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $dirSrv "salida-$Modo.txt") -RedirectStandardError (Join-Path $dirSrv "errores-$Modo.txt") | Out-Null

  $modoEsperado = if ($Modo -eq "simulado") { "simulado" } else { "real" }
  $cfg = $null
  for ($i = 0; $i -lt 90; $i++) {
    Start-Sleep 1
    try { $cfg = Invoke-RestMethod "http://127.0.0.1:$Puerto/api/config" -TimeoutSec 2; break } catch { }
  }
  if (-not $cfg) { Write-Output "NO DESPLEGADO: el servidor no respondió en 90 s (ver logs\servidor\errores-$Modo.txt)."; exit 1 }
  $html = (Invoke-WebRequest "http://127.0.0.1:$Puerto/" -UseBasicParsing -TimeoutSec 5).Content
  if ($cfg.modo -ne $modoEsperado) { Write-Output "NO DESPLEGADO: el servidor respondió en modo '$($cfg.modo)', se esperaba '$modoEsperado'."; exit 1 }
  if ($html -notmatch 'id="root"') { Write-Output "NO DESPLEGADO: la página principal no contiene la aplicación."; exit 1 }
  $inicio = Get-Content (Join-Path $dirSrv "salida-$Modo.txt") -Encoding utf8 -ErrorAction SilentlyContinue | Where-Object { $_ -match '^Beyond the Circuit en' } | Select-Object -Last 1
  $conDiag = [bool]($inicio -match 'diagn')
  if (($Modo -eq "diagnostico") -ne $conDiag) { Write-Output "NO DESPLEGADO: el modo diagnóstico no coincide con lo solicitado ($inicio)."; exit 1 }
  Write-BtcRegistro "despliegues.jsonl" @{ modo = $Modo; puerto = $Puerto; resultado = "ok" }
  Write-Output "DESPLEGADO en http://localhost:$Puerto (modo $Modo). Comprobación HTTP: /api/config y / OK."
} finally {
  Exit-BtcCandado "desplegar"
}
