# Beyond the Circuit — Identificación visual

Primera Spec (`.kiro/specs/visual-identification`): entrada de imágenes e identificación visual de placas electrónicas.

## Abrir la aplicación

```powershell
powershell -ExecutionPolicy Bypass -File scripts\desplegar-local.ps1 -Modo simulado
```

Luego abrir http://localhost:3000. El modo **simulado** no llama a Gemini. Si Node.js no está instalado, se usa la copia portátil de `.tools\node`.

En modo simulado, el selector «Escenario de prueba» elige respuestas ficticias (placas «Placa Demo», no reales): coincidencia, discrepancia con arbitraje, posible alias, disipador, imagen borrosa, sin placa, presencia dudosa, placa desconocida, un proveedor falla y fallan ambos.

La cámara funciona en `localhost` o con HTTPS. Desde un teléfono en la misma red, `http://IP:3000` no es un origen seguro, por lo que el navegador no habilita la cámara (la carga de imágenes sí funciona).

Desarrollo con recarga: `npm run dev` (frontend en http://localhost:5173, con proxy al backend).

## Scripts de automatización

Todos están en `scripts\`, resuelven la raíz del proyecto, usan Node.js del sistema o el portátil y escriben salidas breves. Los detalles quedan en `logs\` (excluido de Git).

| Script | Qué hace |
|---|---|
| `entorno.ps1 [-Rapido]` | Verifica Node.js (≥ 22, sistema o portátil), npm, dependencias instaladas (`npm ls` salvo `-Rapido`), Git, presencia de `GEMINI_API_KEY` (sin leer su valor) y formato de las Specs |
| `verificar-specs.ps1 [-Spec nombre]` | Formato obligatorio de las Specs: `requirements.md` con requisitos numerados, historia de usuario y criterios EARS con SHALL; `design.md` con secciones; `tasks.md` con casillas numeradas que referencian criterios existentes. Solo lectura |
| `validar.ps1 [-Forzar] [-SinE2E]` | typecheck → tests → e2e en secuencia; espera cada etapa, comprueba el código de salida y se detiene en la primera falla. Informe en `logs\validacion\ultimo-informe.md` (aprobadas, fallidas, duración, errores). Si la huella del código no cambió desde la última validación exitosa, no repite (salvo `-Forzar`). Fuerza modo simulado y quita las credenciales: **nunca hace inferencias reales** |
| `punto-control.ps1` | `git diff --check` + formato de Specs + `validar.ps1` (con caché). Es lo que ejecuta el hook al terminar una tarea; se usa a mano cuando una tarea se completa fuera del mecanismo de Specs |
| `desplegar-local.ps1 -Modo simulado\|real\|diagnostico` | Detiene solo el servidor anterior de este proyecto (procesos `node` cuya línea de comandos pertenece al repositorio; si el puerto lo usa otro proceso, se detiene sin tocarlo), inicia el servidor con `iniciar.ps1` o `iniciar-real.ps1` (que compilan el frontend) y comprueba por HTTP `/api/config`, la página principal y el modo. No toca `data\` (registro presupuestario) |
| `publicar.ps1 -Mensaje "..." [-Rutas a,b] [-SoloComprobar]` | Commit y push de un bloque validado. Verifica repositorio, rama actual, identidad, remoto y autenticación (`git ls-remote`); ejecuta `validar.ps1` (con caché); excluye `.env`, `logs\`, `data\`, `node_modules\`, `.tools\`, `dist\`, `config-real.json` y claves; busca claves en el diff. Nunca crea commits vacíos; si no hay archivos modificados pero hay commits locales sin publicar, los empuja. Tras el push verifica que el SHA local coincida con el remoto. Una sola publicación a la vez. No crea ramas ni usa force push. Si algo falla, no hace commit |
| `autorizar-publicacion.ps1 -Mensaje "..." [-Rutas a,b] [-Ahora] [-Cancelar]` | **Punto de control explícito de publicación**: marca el bloque actual como estable y autorizado (`.kiro\publicacion-autorizada.json`, no versionado). El hook `PostTaskExec` lo publica al terminar la próxima tarea si el punto de control pasa, y borra la marca. `-Ahora` publica en el momento por el mismo recorrido |
| `iniciar.ps1`, `iniciar-real.ps1 [-Diagnostico]` | Inicio en primer plano (simulado; real; real con prompts y respuestas en los logs, solo en 127.0.0.1) |

Registros de las automatizaciones: `logs\hooks.jsonl`, `logs\validaciones.jsonl`, `logs\despliegues.jsonl`, `logs\publicaciones.jsonl` (autorizada, publicado con SHA local y remoto, sin cambios, detenido con motivo, omitido por concurrencia), `logs\puntos-control.jsonl`. Los candados de `logs\locks\` evitan ejecuciones concurrentes.

## Hooks de Kiro

Definidos en `.kiro\hooks\task-checks.json`. Todos son de tipo **command** y llaman al despachador único `scripts\hooks\hook.ps1`, que registra cada ejecución en `logs\hooks.jsonl` (hook, evento recibido, resultado, duración) y no permite dos ejecuciones simultáneas del mismo hook.

| Evento | Hook | Efecto |
|---|---|---|
| `PreTaskExec` | `pre-task` | Steering y Skill presentes y no vacíos, formato de Specs y entorno rápido. Código 2 **bloquea** la tarea si falta algo obligatorio |
| `PostTaskExec` | `post-task` | `scripts\punto-control.ps1`. Si pasa **y** existe una autorización de publicación, ejecuta `scripts\publicar.ps1` con su mensaje y sus rutas, y luego borra la autorización. El evento no distingue un bloque estable de una subtarea: sin autorización explícita nunca publica. Hasta 600 s; con la caché, si el código no cambió termina en segundos |
| `SessionStart` | `inicio-sesion` | Una línea de estado (entorno, última validación, servidor) que se agrega al contexto, para evitar exploraciones repetidas |
| `PostFileSave` (`.kiro/specs/*.md`) | `spec-guardada` | Formato de la Spec guardada |

Sin bucles: los hooks de archivos solo leen; los scripts escriben únicamente en `logs\`, que ningún hook vigila. Para comprobar que un evento disparó su hook, revisar `logs\hooks.jsonl`.

## Comprobaciones manuales

```powershell
powershell -ExecutionPolicy Bypass -File scripts\validar.ps1      # equivalente a: npm run typecheck; npm test; npm run e2e
```

## Llamadas reales a Gemini

Requieren la autorización de la usuaria. Configuración: `pruebas-reales\config-real.json`, copia local no versionada de la plantilla `pruebas-reales\config-real.ejemplo.json` (que deja las llamadas reales deshabilitadas) con la política habilitada, el presupuesto global y el número de llamadas; diario `data\real-calls-ledger.jsonl` (creado una sola vez con `npm run ledger:init -- ruta\config.json`; se niega a sobrescribirlo) y `GEMINI_API_KEY` solo en el entorno del servidor.

```powershell
powershell -ExecutionPolicy Bypass -File scripts\desplegar-local.ps1 -Modo real          # o -Modo diagnostico
```

El servidor se niega a arrancar en modo real si falta la política, la clave o si el saldo del diario no se puede recuperar de forma fiable. Cada identificación deja su resumen en `logs\ultimo-diagnostico.md` y sus eventos en `logs\btc-actual.jsonl`.

Diagnóstico sin inferencia (metadatos de los modelos configurados): `npm run diagnostico:modelos -w @btc/server`.

## Identificación: reglas vigentes tras las pruebas reales

- Límites validados: resolución mínima 128 × 128 (por lado, cualquier orientación), recomendada 640 × 480, `salida_max` 2048 y `razonamiento_max` 1024.
- Gemini Decision recibe exactamente dos alternativas en conflicto sobre la misma foto, sin «ninguna de las anteriores». No se invoca cuando un modelo no puede identificar la placa, cuando hay más de dos candidatos ni entre fotos de placas distintas. Su selección es provisional y requiere verificación documental.
- «Agregar foto de esta misma placa» suma una foto a la identificación. «Identificar otra placa» abre una sesión independiente. Si una foto adicional parece de otra placa, el resultado lo informa y permite «Analizar la última foto por separado» (`POST /api/identifications/:id/separar`), que reutiliza las respuestas ya obtenidas sin consultas nuevas.
- La diferencia de `familia` se trata como diferencia de clasificación, no como contradicción (`comparacion.atributos_clasificacion`).
- El diagnóstico (`logs\ultimo-diagnostico.md`) incluye `finishReason`, el motivo del JSON inválido y si la solicitud fue facturada. El diario de llamadas reales distingue intentadas de facturadas.