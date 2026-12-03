# Punto de control explícito de publicación.
# Marca que el bloque funcional actual es estable y está autorizado para publicarse. El hook
# PostTaskExec lo publica al terminar la próxima tarea, solo si el punto de control pasa; después
# borra la marca (una única publicación por autorización).
# Uso: powershell -File scripts\autorizar-publicacion.ps1 -Mensaje "texto" [-Rutas a,b] [-Ahora] [-Cancelar]
#   -Ahora    publica en este momento (punto de control + publicación), sin esperar al hook.
#   -Cancelar elimina una autorización pendiente.
param([string]$Mensaje = "", [string[]]$Rutas = @("."), [switch]$Ahora, [switch]$Cancelar)
. "$PSScriptRoot\lib\comun.ps1"

$marca = Join-Path $script:BtcRaiz ".kiro\publicacion-autorizada.json"
if ($Cancelar) { if (Test-Path $marca) { Remove-Item $marca -Force }; Write-Output "Autorización de publicación cancelada."; exit 0 }
if (-not $Mensaje) { Write-Output "Falta -Mensaje."; exit 1 }
@{ mensaje = $Mensaje; rutas = $Rutas; fecha = (Get-Date).ToString("o") } | ConvertTo-Json | Out-File $marca -Encoding utf8
Write-BtcRegistro "publicaciones.jsonl" @{ resultado = "autorizada"; mensaje = $Mensaje }
if (-not $Ahora) { Write-Output "Publicación autorizada: se ejecutará al terminar la próxima tarea si el punto de control pasa."; exit 0 }

# Publicación inmediata: mismo recorrido que el hook.
& "$PSScriptRoot\hooks\hook.ps1" -Hook post-task
exit $LASTEXITCODE
