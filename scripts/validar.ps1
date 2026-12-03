# Validación secuencial: typecheck, pruebas y e2e. Espera cada etapa y comprueba su código de salida.
# - No ejecuta inferencias reales: fuerza modo simulado y quita GEMINI_API_KEY del proceso.
# - Evita ejecuciones redundantes: si la huella del código no cambió desde la última validación
#   exitosa, no vuelve a ejecutar (salvo -Forzar).
# - Informe: logs\validacion\ultimo-informe.md; salida en consola de pocas líneas.
# Uso: powershell -File scripts\validar.ps1 [-Forzar] [-SinE2E]
param([switch]$Forzar, [switch]$SinE2E)
. "$PSScriptRoot\lib\comun.ps1"

$dir = Get-BtcDirLogs "validacion"
$estadoArchivo = Join-Path $dir "estado.json"
$huella = Get-BtcHuella
$alcance = if ($SinE2E) { "sin-e2e" } else { "completo" }

if (-not $Forzar -and (Test-Path $estadoArchivo)) {
  $previo = Get-Content $estadoArchivo -Raw | ConvertFrom-Json
  if ($previo.huella -eq $huella -and $previo.exito -and ($previo.alcance -eq "completo" -or $previo.alcance -eq $alcance)) {
    Write-Output "SIN CAMBIOS desde la última validación exitosa ($($previo.fecha)): $($previo.aprobadas) pruebas aprobadas. Usar -Forzar para repetir."
    exit 0
  }
}

if (-not (Enter-BtcCandado "validar")) { Write-Output "OCUPADO: otra validación está en curso."; exit 0 }
try {
  if (-not (Set-BtcNode)) { Write-Output "FALLA Node.js no disponible"; exit 1 }
  # Aislamiento: ninguna prueba automática puede usar credenciales ni el modo real.
  $env:GEMINI_API_KEY = $null; $env:GOOGLE_API_KEY = $null; $env:PROVEEDOR = "simulado"; $env:BTC_CONFIG = $null; $env:BTC_DIAGNOSTICO = $null

  $etapas = @(
    @{ nombre = "typecheck"; comando = "npm run typecheck" },
    @{ nombre = "tests"; comando = "npm test" }
  )
  if (-not $SinE2E) { $etapas += @{ nombre = "e2e"; comando = "npm run e2e" } }

  $resultados = @()
  $totalAprobadas = 0; $totalFallidas = 0; $exito = $true
  $swTotal = [Diagnostics.Stopwatch]::StartNew()
  foreach ($e in $etapas) {
    $salida = Join-Path $dir "$($e.nombre).txt"
    $r = Invoke-BtcComando $e.comando $salida
    $texto = Get-Content $salida -Raw -Encoding utf8
    $aprobadas = 0; $fallidas = 0
    foreach ($m in [regex]::Matches($texto, '(?m)^\s*Tests\s+(.+)$')) {
      $linea = $m.Groups[1].Value
      if ($linea -match '(\d+)\s+passed') { $aprobadas += [int]$Matches[1] }
      if ($linea -match '(\d+)\s+failed') { $fallidas += [int]$Matches[1] }
    }
    $errores = @([regex]::Matches($texto, '(?m)^.*(\bFAIL\b|error TS\d+|Error:).*$') | Select-Object -First 8 | ForEach-Object { $_.Value.Trim() })
    $ok = $r.codigo -eq 0
    $resultados += [pscustomobject]@{ etapa = $e.nombre; ok = $ok; codigo = $r.codigo; ms = $r.ms; aprobadas = $aprobadas; fallidas = $fallidas; errores = $errores }
    $totalAprobadas += $aprobadas; $totalFallidas += $fallidas
    if (-not $ok) { $exito = $false; break }
  }
  $swTotal.Stop()

  $fecha = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
  $md = New-Object System.Collections.Generic.List[string]
  $md.Add("# Informe de validación")
  $md.Add("")
  $md.Add("- Fecha: $fecha")
  $md.Add("- Resultado: **$(if ($exito) { 'APROBADA' } else { 'FALLIDA' })**")
  $md.Add("- Pruebas: $totalAprobadas aprobadas, $totalFallidas fallidas")
  $md.Add("- Duración total: $([math]::Round($swTotal.Elapsed.TotalSeconds, 1)) s")
  $md.Add("- Huella del código: $huella")
  $md.Add("- Inferencias reales: ninguna (modo simulado forzado, sin credenciales)")
  $md.Add("")
  $md.Add("| Etapa | Resultado | Código | Duración (s) | Aprobadas | Fallidas |")
  $md.Add("|---|---|---|---|---|---|")
  foreach ($x in $resultados) { $md.Add("| $($x.etapa) | $(if ($x.ok) { 'OK' } else { 'FALLA' }) | $($x.codigo) | $([math]::Round($x.ms / 1000, 1)) | $($x.aprobadas) | $($x.fallidas) |") }
  $conErrores = $resultados | Where-Object { $_.errores.Count -gt 0 }
  if ($conErrores) {
    $md.Add("")
    $md.Add("## Errores (primeras líneas)")
    foreach ($x in $conErrores) { foreach ($l in $x.errores) { $md.Add("- [$($x.etapa)] $l") } }
    $md.Add("")
    $md.Add("Salida completa: logs\validacion\<etapa>.txt")
  }
  $md | Out-File (Join-Path $dir "ultimo-informe.md") -Encoding utf8

  @{ huella = $huella; exito = $exito; alcance = $alcance; fecha = $fecha; aprobadas = $totalAprobadas; fallidas = $totalFallidas } |
    ConvertTo-Json | Out-File $estadoArchivo -Encoding utf8
  Write-BtcRegistro "validaciones.jsonl" @{ exito = $exito; alcance = $alcance; huella = $huella; aprobadas = $totalAprobadas; fallidas = $totalFallidas; ms = [int]$swTotal.ElapsedMilliseconds }

  foreach ($x in $resultados) { Write-Output ("{0,-9} {1,-5} {2,6:N1} s  {3} aprobadas, {4} fallidas" -f $x.etapa, $(if ($x.ok) { "OK" } else { "FALLA" }), ($x.ms / 1000), $x.aprobadas, $x.fallidas) }
  if ($conErrores) { $conErrores | ForEach-Object { $_.errores | Select-Object -First 3 } | ForEach-Object { Write-Output "  $_" } }
  Write-Output "$(if ($exito) { 'VALIDACION OK' } else { 'VALIDACION FALLIDA' }): $totalAprobadas aprobadas, $totalFallidas fallidas, $([math]::Round($swTotal.Elapsed.TotalSeconds, 1)) s (logs\validacion\ultimo-informe.md)"
  exit $(if ($exito) { 0 } else { 1 })
} finally {
  Exit-BtcCandado "validar"
}
