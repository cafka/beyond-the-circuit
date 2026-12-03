# Punto de continuidad: catálogo documental y 3D

Fecha: 3 de diciembre de 2026.

## Estado publicado

- Rama: `main`.
- Spec vigente: `.kiro/specs/board-documentation-3d-catalog/`, que autoriza la vertical aprobada de los Módulos C–G sin cambiar las reglas de identificación visual.
- Alcance implementado: tareas 1 a 4.6. Incluye la precondición de ejecución, límites de paquetes, utilidades deterministas, contratos versionados, migraciones SQLite `001`–`004`, repositorios agregados y las pruebas de integración deterministas de repositorios.
- La metadata y los checkmarks de `tasks.md` siguen bajo control del orquestador; este punto de continuidad no los modifica manualmente.
- Próxima tarea exacta: **5.1 Implement `ArtifactStore`, `LocalArtifactStore`, and an in-memory contract-test store**. La tarea 6.1 está en la misma ola de dependencias, pero no se inició en este cierre.

## Validación registrada

La evidencia se conserva de forma append-only en `logs/validaciones.jsonl`. No se repitieron las validaciones enfocadas que la usuaria ya había ejecutado.

- Último punto de control completo aprobado antes de la ola de repositorios: huella `9ADA6263152F4308`, 335 pruebas aprobadas, 0 fallidas, 31.362 s. Esas 335 incluyen las 284 pruebas base existentes y 51 pruebas deterministas nuevas de las tareas 1–3.4.
- Suites enfocadas actuales de las tareas 4.1–4.6: 25 pruebas únicas aprobadas y 0 fallidas: `catalog-sqlite.test.ts` 8, `catalog-core-repositories.test.ts` 3, `catalog-geometry-education-repositories.test.ts` 6, `catalog-operational-repositories.test.ts` 5 y `catalog-repositories.integration.test.ts` 3.
- Total autoritativo por unión de registros, sin contar reejecuciones duplicadas: **360 pruebas únicas aprobadas**. Es una consolidación del último punto completo y las suites enfocadas posteriores, no una nueva ejecución completa.
- Tarea 4.6: Vitest 5.1.2, 1/1 archivo y 3/3 pruebas aprobadas, 772 ms totales y 252 ms de cuerpo. Cubre migraciones y rollback por FK entre familias; historia inmutable de versiones/contradicciones y auditoría append-only; y serialización de leases, single-flight de validación y reservas de intentos.
- Últimas reejecuciones manuales, conservadas como evidencia histórica sin aumentar el total único: tarea 4.3, 3/3 en 617 ms; tarea 4.5, 5/5 en 736 ms. Los registros exitosos anteriores de esas suites, 673 ms y 791 ms respectivamente, no se sobrescribieron.
- Todas estas pruebas son deterministas o simuladas, con bases temporales, fixtures/fakes y cero operaciones de red. No validan una integración real ni el `First_Acceptance_Gate`.
- El último intento de validación completa posterior quedó registrado como fallido en typecheck antes de ejecutar pruebas. No se presenta como aprobado ni se usa en el total. Las suites enfocadas posteriores son la evidencia vigente para las tareas 4.3–4.6.

No se calcula un tiempo total acumulado mezclando ejecuciones completas, enfocadas y reejecuciones, porque sería doble conteo. Se conservan los tiempos individuales disponibles en los registros. No se informan tiempos que no fueron suministrados.

## Servicios, créditos y estado funcional

- Este bloque de tareas C–G realizó **cero** consultas Gemini, descargas, búsquedas documentales, conversiones CAD, llamadas a proveedores externos y consumo de créditos.
- El historial previo de identificación visual se conserva por separado. El último saldo documentado de ese historial es USD 0.66577805 gastados de USD 10, USD 9.33422195 disponibles y 313 intentos disponibles. No se infiere costo a partir del tiempo.
- Recuperación de documentación oficial: no implementada ni ejecutada. Solo existen contratos, esquemas y persistencia preparatoria.
- Artifact store y activación por checksum: no implementados; comienzan en 5.1.
- Generación o conversión 3D/CAD/GLB: no implementada ni ejecutada. No existe un modelo 3D generado para Raspberry Pi 5.
- Fichas educativas y proyección interactiva: no implementadas ni generadas. Los archivos de frontend presentes son límites estructurales, no una experiencia funcional validada.
- `First_Acceptance_Gate` real de Raspberry Pi 5: pendiente. Ninguna prueba determinista o simulada se presenta como aceptación real.

## Camino pendiente hasta el First_Acceptance_Gate

Quedan las tareas obligatorias 5–20: artifact store; registro operativo y autorización; ingestión y evidencia; planificación y recuperación documental; checkpoint 9; CAD, GLB y geometría parcial; mapeos y fichas; matching, publicación y reanálisis; API; interfaz React/Three.js; preparación determinista de Raspberry Pi 5; coordinación de validación; integración vertical; checkpoint 18; preflight offline y autorización separada; ejecución real 19.6; y preservación del resultado en el checkpoint 20.

La ejecución real 19.6 permanece bloqueada hasta completar y revisar el manifiesto offline 19.5 y recibir una autorización nueva que coincida con ese manifiesto. No se deben invocar servicios, descargar documentación ni convertir CAD por anticipado.

## Seguridad y archivos locales

- No se versionan `data/`, `logs/`, `pruebas-reales/config-real.json`, fotografías reales ni resultados generados de experimentos.
- `logs/validaciones.jsonl` contiene los registros append-only de este cierre, pero permanece local e ignorado.
- Las pruebas que contienen cadenas con aspecto de credencial usan valores falsos para verificar redacción; no son secretos reales.
- No copiar claves, tokens, credenciales, prompts diagnósticos ni respuestas crudas a archivos versionados.

## Ejecución en Windows

Ejecutar desde la raíz del repositorio. En cada sesión que necesite Node o npm:

```powershell
$env:Path = "$PWD\.tools\node;$env:Path"
.\.tools\node\npm.cmd <comando>
```

Los scripts de prueba de los paquetes ya incluyen `--run`; para una prueba enfocada se pasa solo su ruta después de `--`. Limitar validaciones enfocadas a 120 segundos. Ante fallos repetidos de la herramienta, detener los reintentos y entregar el comando manual exacto.
