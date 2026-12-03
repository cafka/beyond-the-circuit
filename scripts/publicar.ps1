# Commit y push de un bloque funcional validado.
# Comprueba, en orden, y se detiene ante el primer problema (sin modificar nada):
#   repositorio, rama actual (no crea ramas), identidad, remoto, autenticación (git ls-remote),
#   validación completa (scripts\validar.ps1), archivos prohibidos y secretos en lo que se publica.
# Nunca usa force push. Publica solo las rutas indicadas (por defecto, todo lo no ignorado).
# Uso: powershell -File scripts\publicar.ps1 -Mensaje "texto" [-Rutas a,b] [-Remoto origin] [-SoloComprobar]
param(
  [Parameter(Mandatory = $true)][string]$Mensaje,
  [string[]]$Rutas = @("."),
  [string]$Remoto = "origin",
  [switch]$SoloComprobar
)
. "$PSScriptRoot\lib\comun.ps1"
# Git escribe avisos en stderr; en Windows PowerShell 5.1 eso no debe interrumpir el script.
# Cada paso comprueba explícitamente $LASTEXITCODE.
$ErrorActionPreference = "Continue"

function Detener([string]$t) { Exit-BtcCandado "publicar"; Write-Output "NO PUBLICADO: $t"; Write-BtcRegistro "publicaciones.jsonl" @{ resultado = "detenido"; motivo = $t }; exit 1 }

if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Detener "Git no está disponible." }
if (-not (Test-Path (Join-Path $script:BtcRaiz ".git"))) { Detener "el proyecto no es un repositorio Git (falta git init y un remoto)." }
$rama = (git branch --show-current 2>$null)
if (-not $rama) { Detener "HEAD desacoplado: no hay rama actual." }
if (-not (git config user.name) -or -not (git config user.email)) { Detener "falta la identidad de Git (user.name / user.email)." }
$url = git remote get-url $Remoto 2>$null
if (-not $url) { Detener "no existe el remoto '$Remoto'." }
git ls-remote --heads $Remoto *> $null
if ($LASTEXITCODE -ne 0) { Detener "no se pudo autenticar o acceder al remoto '$Remoto'." }

# Una sola publicación a la vez (el candado se libera al terminar o al detenerse).
if (-not (Enter-BtcCandado "publicar")) {
  Write-BtcRegistro "publicaciones.jsonl" @{ resultado = "omitido_concurrente" }
  Write-Output "OCUPADO: otra publicación está en curso."; exit 0
}

# SHA de la rama en el remoto (vacío si todavía no existe). Sirve para detectar commits locales
# pendientes de push aunque no haya archivos modificados, y para verificar después del push.
function Get-ShaRemoto { ((git ls-remote $Remoto "refs/heads/$rama" 2>$null) -split '\s+' | Select-Object -First 1) }
$shaLocalPrevio = git rev-parse -q --verify HEAD 2>$null
$pendientes = [bool]($shaLocalPrevio -and $shaLocalPrevio -ne (Get-ShaRemoto))

# Validación previa (usa la caché: no repite si el código no cambió).
& "$PSScriptRoot\validar.ps1" | Select-Object -Last 1 | ForEach-Object { Write-Output $_ }
if ($LASTEXITCODE -ne 0) { Detener "la validación falló." }

# Rutas que nunca se publican, aunque se intenten agregar.
$prohibido = '(^|/)(\.env($|\.)|logs/|data/|node_modules/|\.tools/|dist/|coverage/)|\.(pem|key|p12|log)$|real-calls-ledger|(^|/)config-real\.json$|publicacion-autorizada\.json$'
git add -- $Rutas
$preparados = @(git diff --cached --name-only)
# Solo se controlan altas y modificaciones: retirar del índice una ruta prohibida está permitido.
$malos = @(git diff --cached --name-only --diff-filter=d) | Where-Object { $_ -match $prohibido -and $_ -ne ".env.example" }
if ($malos) { git reset -q -- $malos; Detener "se excluyeron rutas prohibidas: $($malos -join ', '). Revisar .gitignore." }
if (-not $preparados -and -not $pendientes) {
  Exit-BtcCandado "publicar"
  Write-BtcRegistro "publicaciones.jsonl" @{ resultado = "sin_cambios"; rama = $rama }
  Write-Output "SIN CAMBIOS que publicar en $rama."; exit 0
}

if ($preparados) {
  # Secretos en el contenido que se publica (sin mostrar valores).
  $diff = git diff --cached -U0
  $clave = [Environment]::GetEnvironmentVariable("GEMINI_API_KEY", "User")
  if (($diff -match 'AIza[0-9A-Za-z_\-]{30,}') -or ($clave -and ($diff -join "`n").Contains($clave))) { $clave = $null; git reset -q; Detener "se detectó una posible clave en los cambios." }
  $clave = $null
  git diff --cached --check *> $null
  if ($LASTEXITCODE -ne 0) { git reset -q; Detener "git diff --check detectó errores de espacios o marcadores de conflicto." }
}

if ($SoloComprobar) {
  if ($preparados) { git reset -q }
  Exit-BtcCandado "publicar"
  Write-Output "COMPROBADO: $($preparados.Count) archivo(s) listos y commits pendientes de push: $pendientes, en $Remoto/$rama (sin commit)."; exit 0
}

# Sin archivos preparados no se crea commit (nunca commits vacíos): solo se empujan los pendientes.
if ($preparados) {
  git commit -q -m $Mensaje
  if ($LASTEXITCODE -ne 0) { Detener "falló git commit." }
}
$hayUpstream = git rev-parse --abbrev-ref --symbolic-full-name "@{u}" 2>$null
if ($hayUpstream) { git push -q $Remoto $rama } else { git push -q -u $Remoto $rama }
if ($LASTEXITCODE -ne 0) { Detener "falló git push (el commit local se conserva)." }
$shaLocal = git rev-parse HEAD
$shaRemoto = Get-ShaRemoto
if ($shaLocal -ne $shaRemoto) { Detener "después del push el SHA remoto ($shaRemoto) no coincide con el local ($shaLocal)." }
Exit-BtcCandado "publicar"
Write-BtcRegistro "publicaciones.jsonl" @{ resultado = "publicado"; commit = $shaLocal; sha_remoto = $shaRemoto; rama = $rama; archivos = $preparados.Count; solo_pendientes = (-not $preparados) }
Write-Output "PUBLICADO $($shaLocal.Substring(0, 7)) en $Remoto/$rama ($($preparados.Count) archivo(s)); SHA local = remoto."
