# Despachador único de hooks de Kiro (acciones de tipo command).
# - Registra cada ejecución en logs\hooks.jsonl (hook, evento recibido, resultado, duración).
# - Evita ejecuciones concurrentes del mismo hook (candado por PID).
# - Salida breve: solo lo necesario, para consumir poco contexto.
# - Solo lectura sobre las rutas que vigilan los hooks de archivos: no puede provocar bucles.
# Códigos: 0 éxito; 2 bloquea la acción (solo en pre-task, por configuración obligatoria ausente).
param([Parameter(Mandatory = $true)][ValidateSet("pre-task", "post-task", "inicio-sesion", "spec-guardada")][string]$Hook)
. "$PSScriptRoot\..\lib\comun.ps1"

# Kiro envía el contexto del evento por stdin (JSON). Solo se conservan el nombre del evento y
# los NOMBRES de las claves de primer nivel (nunca sus valores), para distinguir un evento real de
# Kiro de una invocación manual.
$evento = $null; $claves = @()
try {
  if ([Console]::IsInputRedirected) {
    $entrada = [Console]::In.ReadToEnd()
    if ($entrada) {
      $j = $entrada | ConvertFrom-Json -ErrorAction SilentlyContinue
      if ($j) { $evento = $j.hook_event_name; if (-not $evento) { $evento = $j.event }; $claves = @($j.PSObject.Properties.Name) }
    }
  }
} catch { }

$sw = [Diagnostics.Stopwatch]::StartNew()
if (-not (Enter-BtcCandado "hook-$Hook")) {
  Write-BtcRegistro "hooks.jsonl" @{ hook = $Hook; evento = $evento; resultado = "omitido_concurrente"; ms = 0 }
  exit 0
}
$codigo = 0; $resumen = ""
try {
  switch ($Hook) {
    "pre-task" {
      # Configuración obligatoria (comprobación original del proyecto) y formato de Specs.
      foreach ($f in @(".kiro\steering\architecture.md", ".kiro\skills\spec-review\SKILL.md")) {
        $p = Join-Path $script:BtcRaiz $f
        if (-not (Test-Path $p)) { [Console]::Error.WriteLine("FALTA archivo de configuracion: $f"); $codigo = 2 }
        elseif ((Get-Item $p).Length -eq 0) { [Console]::Error.WriteLine("Archivo de configuracion vacio: $f"); $codigo = 2 }
      }
      if ($codigo -eq 0) {
        $s = & "$PSScriptRoot\..\verificar-specs.ps1"
        if ($LASTEXITCODE -ne 0) { $s | ForEach-Object { [Console]::Error.WriteLine($_) }; $codigo = 2 }
      }
      if ($codigo -eq 0) {
        $s = & "$PSScriptRoot\..\entorno.ps1" -Rapido
        $resumen = ($s | Where-Object { $_ -notmatch '^OK' }) -join " | "
        if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine("Entorno incompleto: $resumen"); $codigo = 2 }
      }
    }
    "post-task" {
      $s = & "$PSScriptRoot\..\punto-control.ps1"
      $codigo = $LASTEXITCODE
      $resumen = ($s | Select-Object -Last 1)
      # Publicación: solo con punto de control aprobado y autorización explícita del bloque
      # (el evento no distingue un bloque estable de una subtarea).
      $marca = Join-Path $script:BtcRaiz ".kiro\publicacion-autorizada.json"
      if ($codigo -eq 0 -and (Test-Path $marca)) {
        $aut = Get-Content $marca -Raw -Encoding utf8 | ConvertFrom-Json
        $p = & "$PSScriptRoot\..\publicar.ps1" -Mensaje $aut.mensaje -Rutas @($aut.rutas)
        $codigoPub = $LASTEXITCODE
        $linea = ($p | Where-Object { $_ -match '^(PUBLICADO|NO PUBLICADO|SIN CAMBIOS|OCUPADO)' } | Select-Object -Last 1)
        if ($codigoPub -eq 0 -and $linea -notmatch '^OCUPADO') { Remove-Item $marca -Force }
        $resumen = "$resumen | publicación: $linea"
        Write-Output "publicacion: $linea"
        if ($codigoPub -ne 0) { $codigo = 1 }
      } elseif (Test-Path $marca) {
        $resumen = "$resumen | publicación pendiente: el punto de control no pasó"
      }
    }
    "inicio-sesion" {
      # Estado breve para el contexto de la sesión (stdout se reenvía al agente).
      $s = & "$PSScriptRoot\..\entorno.ps1" -Rapido
      $problemas = @($s | Where-Object { $_ -notmatch '^OK' })
      $estado = Join-Path $script:BtcRaiz "logs\validacion\estado.json"
      $val = if (Test-Path $estado) { $e = Get-Content $estado -Raw | ConvertFrom-Json; "$(if ($e.exito) { 'OK' } else { 'FALLIDA' }) $($e.fecha), $($e.aprobadas) aprobadas$(if ($e.huella -ne (Get-BtcHuella)) { ' (código modificado desde entonces)' })" } else { "sin registro" }
      $srv = try { $c = Invoke-RestMethod "http://127.0.0.1:3000/api/config" -TimeoutSec 2; "activo en :3000, modo $($c.modo)" } catch { "detenido" }
      Write-Output "[Beyond the Circuit] Entorno: $(if ($problemas) { $problemas -join ' | ' } else { 'OK' }). Última validación: $val. Servidor: $srv. Scripts: scripts\validar.ps1, punto-control.ps1, desplegar-local.ps1, publicar.ps1."
      $resumen = "entorno=$($problemas.Count) problemas; servidor=$srv"
    }
    "spec-guardada" {
      $s = & "$PSScriptRoot\..\verificar-specs.ps1"
      $codigo = $LASTEXITCODE
      $resumen = ($s | Select-Object -First 3) -join " | "
    }
  }
} catch {
  $codigo = 1; $resumen = "error: $($_.Exception.Message)"
} finally {
  Exit-BtcCandado "hook-$Hook"
  Write-BtcRegistro "hooks.jsonl" @{ hook = $Hook; evento = $evento; claves_stdin = ($claves -join ","); resultado = $(if ($codigo -eq 0) { "ok" } elseif ($codigo -eq 2) { "bloqueado" } else { "fallo" }); codigo = $codigo; ms = [int]$sw.ElapsedMilliseconds; resumen = $resumen }
}
exit $codigo
