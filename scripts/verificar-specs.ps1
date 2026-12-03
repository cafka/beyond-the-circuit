# Comprueba el formato obligatorio de las Specs de Kiro en .kiro/specs/<nombre>/.
# - requirements.md: requisitos numerados, cada uno con historia de usuario y criterios EARS (SHALL).
# - design.md: al menos una sección de nivel 2.
# - tasks.md: lista de casillas numeradas; cada tarea de primer nivel referencia requisitos existentes.
# Uso: powershell -File scripts\verificar-specs.ps1 [-Spec nombre] [-Silencioso]
# Solo lectura. Código 0 si todo es válido, 1 si hay errores.
param([string]$Spec = "", [switch]$Silencioso)
. "$PSScriptRoot\lib\comun.ps1"

$errores = New-Object System.Collections.Generic.List[string]
$base = Join-Path $script:BtcRaiz ".kiro\specs"
$dirs = if ($Spec) { @(Get-Item (Join-Path $base $Spec)) } elseif (Test-Path $base) { @(Get-ChildItem $base -Directory) } else { @() }

foreach ($d in $dirs) {
  $n = $d.Name
  # Bugfix Spec nativa: bugfix.md sustituye a requirements.md (secciones 1 Defecto, 2 Esperado, 3 Sin cambios).
  $esBugfix = (Test-Path (Join-Path $d.FullName "bugfix.md")) -and -not (Test-Path (Join-Path $d.FullName "requirements.md"))
  foreach ($f in @($(if ($esBugfix) { "bugfix.md" } else { "requirements.md" }), "design.md", "tasks.md")) {
    if (-not (Test-Path (Join-Path $d.FullName $f))) { $errores.Add("${n}: falta $f") }
  }
  $req = Join-Path $d.FullName "requirements.md"
  $criterios = @{}
  if ($esBugfix) {
    $bug = Join-Path $d.FullName "bugfix.md"
    foreach ($l in Get-Content $bug -Encoding utf8) {
      if ($l -match '^(\d+)\.(\d+)\s+(WHEN|IF|WHILE|WHERE)\b') {
        $s = $Matches[1]; if (-not $criterios.ContainsKey($s)) { $criterios[$s] = @() }
        $criterios[$s] += $Matches[2]
        if ($s -eq "2" -and $l -notmatch '\bSHALL\b') { $errores.Add("${n}: comportamiento esperado $s.$($Matches[2]) sin SHALL") }
        if ($s -eq "3" -and $l -notmatch 'SHALL CONTINUE TO') { $errores.Add("${n}: comportamiento sin cambios $s.$($Matches[2]) sin SHALL CONTINUE TO") }
      }
    }
    foreach ($s in @("1", "2", "3")) { if (-not $criterios.ContainsKey($s)) { $errores.Add("${n}: bugfix.md sin elementos en la sección $s") } }
    $req = $null
  }
  if ($req -and (Test-Path $req)) {
    $actual = $null; $enCriterios = $false; $historia = @{}
    foreach ($l in Get-Content $req -Encoding utf8) {
      if ($l -match '^###\s+(Requisito|Requirement)\s+(\d+)') { $actual = $Matches[2]; $criterios[$actual] = @(); $enCriterios = $false; continue }
      if (-not $actual) { continue }
      if ($l -match '^\*\*(Historia de usuario|User Story):\*\*') { $historia[$actual] = $true }
      if ($l -match '^####\s+(Criterios de aceptaci|Acceptance Criteria)') { $enCriterios = $true; continue }
      if ($l -match '^#{1,3}\s') { $enCriterios = $false; if ($l -notmatch '^###') { $actual = $null }; continue }
      if ($enCriterios -and $l -match '^(\d+)\.\s+(.*)$') {
        $criterios[$actual] += $Matches[1]
        if ($Matches[2] -notmatch '\bSHALL\b') { $errores.Add("${n}: criterio $actual.$($Matches[1]) sin SHALL (EARS)") }
      }
    }
    if ($criterios.Count -eq 0) { $errores.Add("${n}: requirements.md sin requisitos numerados") }
    foreach ($k in $criterios.Keys) {
      if (-not $historia[$k]) { $errores.Add("${n}: requisito $k sin historia de usuario") }
      if ($criterios[$k].Count -eq 0) { $errores.Add("${n}: requisito $k sin criterios de aceptación") }
    }
  }
  $dis = Join-Path $d.FullName "design.md"
  if ((Test-Path $dis) -and -not (Select-String -Path $dis -Pattern '^##\s' -Quiet)) { $errores.Add("${n}: design.md sin secciones de nivel 2") }
  $tar = Join-Path $d.FullName "tasks.md"
  if (Test-Path $tar) {
    $tareas = 0; $numActual = $null; $refs = @{}
    foreach ($l in Get-Content $tar -Encoding utf8) {
      if ($l -match '^- \[( |x|X|-|~)\] (\d+)\.\s') { $tareas++; $numActual = $Matches[2]; $refs[$numActual] = $false; continue }
      if ($l -match '^- \[') { $errores.Add("${n}: tarea de primer nivel sin número: $($l.Trim())") }
      if ($numActual -and $l -match '_(Requisitos|Requirements):\s*(.+?)_') {
        $refs[$numActual] = $true
        foreach ($m in [regex]::Matches($Matches[2], '(\d+)\.(\d+)(\s+a\s+(\d+)\.(\d+))?')) {
          $r = $m.Groups[1].Value
          if ($criterios.Count -and -not $criterios.ContainsKey($r)) { $errores.Add("${n}: tarea $numActual referencia el requisito inexistente $r") }
          elseif ($criterios.Count -and $criterios[$r] -notcontains $m.Groups[2].Value) { $errores.Add("${n}: tarea $numActual referencia el criterio inexistente $r.$($m.Groups[2].Value)") }
        }
      }
    }
    if ($tareas -eq 0) { $errores.Add("${n}: tasks.md sin tareas con casilla") }
    foreach ($k in $refs.Keys) { if (-not $refs[$k]) { $errores.Add("${n}: tarea $k sin referencia a requisitos") } }
  }
}

if (-not $Silencioso) {
  if ($errores.Count) { $errores | Select-Object -First 15 | ForEach-Object { Write-Output "SPEC  $_" }; if ($errores.Count -gt 15) { Write-Output "SPEC  ... y $($errores.Count - 15) más" } }
  else { Write-Output "OK    $($dirs.Count) Spec(s) con formato válido" }
}
exit $(if ($errores.Count) { 1 } else { 0 })
