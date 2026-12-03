# Plan de implementación: Identificación visual (visual-identification)

*Estado: APROBADO e implementado (2 de diciembre de 2026) salvo 12.3 y 12.4, bloqueadas hasta la autorización del presupuesto de Gemini. Ver «Registro de ejecución» al final.*

Referencias: `requirements.md` y `design.md` de esta Spec.

Criterios del plan:

- Cada tarea es pequeña, produce algo comprobable y cita los requisitos que cubre.
- El orden sigue las dependencias. Primero se construye el flujo completo con proveedores simulados (tareas 1 a 9), luego la interfaz (10 y 11) y al final la integración real (12).
- Todas las pruebas usan `MockProvider` y `MockDecision`, salvo la tarea 12. Ninguna tarea ejecuta llamadas pagas. La tarea 12 queda bloqueada hasta que la usuaria autorice un presupuesto.
- Pruebas con Vitest (ejecución única con `vitest --run`) y propiedades con fast-check.

Decisiones menores que este plan propone y que la aprobación de Tasks confirmaría (no estaban en el diseño):

- Estructura en npm workspaces: `packages/shared` (esquemas Zod y tipos), `packages/server` y `packages/web`.
- Framework HTTP del backend: **Fastify**, por su validación de esquemas, el límite de tamaño de cuerpo integrado y su soporte para TypeScript. Alternativa: Express.
- Frontend con **Vite**.

---

- [x] 1. Estructura del proyecto y verificaciones técnicas pendientes
  - [x] 1.1 Crear los workspaces `shared`, `server` y `web` con TypeScript estricto, Vitest y un script `test` que ejecute `vitest --run` en todos
    - Comprobación: `npm test` termina sin errores, con una prueba trivial por paquete
  - [x] 1.2 Instalar `@google/genai` (3.2.0 o posterior) en `server` y registrar la versión exacta
    - _Requisitos: 3.13, 8.1_
  - [x] 1.3 (T0-a) Confirmar en los tipos del paquete instalado la firma de `decisions.create`, la unión discriminada de respuestas, `usage` y la forma de un bloque de imagen en línea. Documentar el resultado en `design.md` §8.2, sin llamadas
    - Comprobación: un archivo `decision-types.check.ts` compila con `tsc --noEmit` usando esos tipos
  - [x] 1.4 (T0-b) Confirmar en los tipos y en la documentación oficial ya citada el soporte de Structured Outputs (`responseSchema` o equivalente), la relación entre `maxOutputTokens` y los tokens de razonamiento, y cómo limitar el razonamiento. Documentar en `design.md` §13, sin llamadas
  - _Requisitos: 3.6, 5.3, 7.5, 7.7_

- [x] 2. Contratos compartidos (`packages/shared`)
  - [x] 2.1 Esquema Zod de `ObservacionModelo` con todos los campos del Requisito 3.3, `null` admitido, límites de longitud y de elementos configurables, y sin campos de confianza
  - [x] 2.2 Esquemas de `IdentificationResult`, `ObservacionRegistrada`, `Contradiccion`, `Hallazgo`, `RegistroConsulta` y `EstadoIdentificacion` con `schema_version`
  - [x] 2.3 Generación de JSON Schema a partir de `ObservacionModelo` para Structured Outputs
  - [x] 2.4 Pruebas de contrato: aceptan `null`, rechazan campos de confianza y campos desconocidos, rechazan listas por encima del límite, y el JSON Schema generado coincide con el esquema Zod
  - _Requisitos: 3.3, 3.4, 3.5, 6.4_

- [x] 3. Configuración (`ConfigService`)
  - [x] 3.1 Archivo de configuración versionado y validado con Zod: identificadores de modelos, límites de imagen, tokens, tiempos, reintentos, rondas, sesiones, memoria y vencimiento, niveles de atributo, mínimo de candidato razonable y `RealCallsPolicy` con `enabled: false` por defecto
  - [x] 3.2 Tarifas con fecha de vigencia (§9.1 del diseño) y función `tarifaVigente(modelo, fecha)`
  - [x] 3.3 Pruebas: una configuración inválida se rechaza al iniciar; `tarifaVigente` devuelve la tarifa de `gemini-3.8-flash` correcta antes y después del 1/1/2027; las claves se leen solo del entorno y no aparecen en la configuración serializada
  - _Requisitos: 3.13, 7.5, 7.9, 8.2_

- [x] 4. Comparador (`Comparator`), función pura
  - [x] 4.1 Normalización superficial y comparación de dos valores en `igual`, `posible_equivalencia` o `distinto` (§6.2), preservando números, sufijos y términos de variante
  - [x] 4.2 Cálculo de todos los hallazgos y Contradicciones sobre las observaciones acumuladas, con tipo (`entre_modelos`, `entre_imagenes`, `declarada_por_modelo`) y procedencia (§6.3)
  - [x] 4.3 Asignación de estado en el orden de §6.4: presencia, candidato razonable, conflictos de identidad, condiciones de `provisional` y `candidata_consistente`
  - [x] 4.4 Pruebas de ejemplo: coincidencia; dato nulo frente a conocido; diferencia superficial; falsa equivalencia (`X` frente a `X Pro`); contradicción entre variantes; modelo comercial igual con `sku` en conflicto; discrepancia irrelevante; ausencia de placa; presencia desconocida; sin candidato; foto adicional que contradice la anterior; imagen con disipador; modelos casi idénticos
  - [x] 4.5 Pruebas de propiedades: determinismo, e independencia del orden de modelos y de imágenes
  - _Requisitos: 2.3, 2.6, 2.7, 4.1 a 4.13, 5.9, 8.2, 8.6_

- [x] 5. Control de presupuesto (`BudgetGuard` y `CostLedger`)
  - [x] 5.1 Estimación conservadora (§9.2), con entrada, salida y razonamiento para los modelos principales, y solo entrada para Decision
  - [x] 5.2 Reserva atómica y síncrona contra el presupuesto por identificación y el global; reserva conjunta (todo o nada) para las consultas paralelas
  - [x] 5.3 Liquidación según la tabla de §9.4 y registro separado de `costo_estimado`, `costo_calculado_con_usage` y `costo_informado`
  - [x] 5.4 Pruebas: presupuesto agotado; N reservas concurrentes con `Promise.all` nunca superan ninguno de los dos presupuestos; una consulta fallida o cancelada no libera la reserva; un rechazo previo confirmado sí la libera; la latencia no interviene en el costo
  - _Requisitos: 7.1 a 7.4, 7.7, 8.6_

- [x] 6. Proveedores y validación de respuestas
  - [x] 6.1 Puerto `ModelProvider` y `MockProvider` configurable con fixtures por imagen y modelo, incluidos errores, tiempos agotados, JSON inválido y JSON codificado como cadena
  - [x] 6.2 `ResponseValidator`: valida contra el esquema y rechaza JSON dentro de una cadena
  - [x] 6.3 Constructor de prompt: una sola imagen, idioma elegido, transcripción literal de nombres y códigos, sin identidades previas ni pedidos de confianza o narración
  - [x] 6.4 Puerto `DecisionPort`, `MockDecision` y la función pura que arma la pregunta `choice` (claves deterministas `c1…` y comodín `a0_ninguna`) y normaliza la respuesta descartando `probabilities` y `confidence`
  - [x] 6.5 Pruebas: rechazo de JSON inválido y de JSON en cadena; el prompt no contiene identidades previas ni campos de confianza e incluye el idioma; el empate exacto en Decision cae en el comodín; una clave desconocida da respuesta no utilizable
  - _Requisitos: 3.4, 3.6, 3.7, 3.9, 3.10, 3.14, 5.2, 5.3, 5.6, 8.1, 8.3_

- [x] 7. Orquestador
  - [x] 7.1 Ronda de identificación: reserva, consulta paralela, validación, reintentos acotados con reserva por reintento, registro de `proveedor_fallido` y llamada al comparador
  - [x] 7.2 Invocación de Decision solo bajo las condiciones de §8.1, con reserva previa, y aplicación de la tabla de §8.5
  - [x] 7.3 Solicitud de evidencia adicional (zona o rasgo) y cierre por máximo de rondas
  - [x] 7.4 Pruebas: discrepancia de identidad con Decision que elige candidato (`provisional`, Contradicciones `arbitrada`, observaciones intactas); Decision con `ninguna` o sin respuesta utilizable (`ambigua`); sin candidatos (no se invoca Decision); falla de un proveedor; falla de ambos; agotamiento del presupuesto a mitad de ronda; límite de reintentos; coincidencia incorrecta entre modelos nunca presentada como confirmada; placa desconocida
  - _Requisitos: 3.1, 3.10 a 3.12, 4.7, 5.1 a 5.9, 7.3, 7.4, 8.6_

- [x] 8. Sesiones y API (`SessionStore` e `IdentificationApi`)
  - [x] 8.1 `SessionStore` en memoria con límites de sesiones, imágenes, bytes y vencimiento que elimina las imágenes
  - [x] 8.2 Endpoints de §4 con Fastify, límite de tamaño de cuerpo, revalidación de formato, tamaño, resolución y decodificación de la imagen, y `Idempotency-Key`
  - [x] 8.3 Rechazo de imagen duplicada por hash dentro de la sesión, 409 con ronda en curso y 429 al superar el máximo de sesiones
  - [x] 8.4 Pruebas de API con `MockProvider`: flujo completo de una ronda; foto adicional; duplicados; 409; 429; vencimiento; ninguna respuesta ni registro contiene claves
  - _Requisitos: 1.4, 1.5, 2.1, 3.2, 5.6, 6.4, 6.5, 7.6, 7.8_

- [x] 9. Punto de control: flujo completo simulado
  - Ejecutar `npm test` y verificar que pasan todos los casos del Requisito 8.6 con proveedores simulados. Revisar con la usuaria antes de continuar con la interfaz. Esto no valida la integración real
  - _Requisitos: 8.6, 8.7_

- [x] 10. Interfaz: entrada de imágenes (`packages/web`)
  - [x] 10.1 i18next con `es` y `en` y `LanguageSelector` persistido; el idioma se envía en cada solicitud
  - [x] 10.2 `LocalImageValidator` como función pura (MIME, firma del archivo, tamaño, resolución y decodificación) con pruebas
  - [x] 10.3 `CaptureView`: cámara trasera preferida con selector, carga de archivo, mensajes por permiso denegado, cámara ausente o contexto no seguro, y recomendación de vista cenital sin exigir desmontar nada
  - [x] 10.4 Pruebas de componentes: la carga de archivos sigue disponible cuando falla la cámara; una imagen inválida no genera solicitud al backend
  - _Requisitos: 1.1 a 1.8, 2.1, 6.6, 6.7_

- [x] 11. Interfaz: resultado
  - [x] 11.1 `ResultView`: estado, identidad con atributos `null` como «sin determinar», evidencias, hallazgos, Contradicciones con procedencia, resultado del arbitraje, advertencias de imagen y evidencia solicitada
  - [x] 11.2 Aviso «Identificación no confirmada documentalmente» en todos los estados, sin depender solo del color, y acción para agregar otra foto
  - [x] 11.3 Pruebas de componentes: el aviso aparece en los siete estados, incluido `candidata_consistente`; los cinco resultados de R2.7 se distinguen; navegación por teclado y etiquetas accesibles; textos en ambos idiomas
  - _Requisitos: 2.4, 2.5, 2.7, 6.1 a 6.3, 6.6, 6.7_

- [ ] 12. Integración real (**bloqueada hasta autorización de la usuaria**)
  - [x] 12.1 `GeminiProvider` y `GeminiDecisionAdapter` con el SDK oficial y `apiVersion: "v1beta"`, conectados a los puertos existentes. Pruebas unitarias con el cliente del SDK sustituido por un doble, sin red
  - [x] 12.2 Suite de integración separada, excluida de `npm test`, que se niega a ejecutarse si `RealCallsPolicy.enabled` es `false`
  - [ ] 12.3 Con la autorización y el presupuesto aprobados: comprobar disponibilidad de los tres modelos, ejecutar el conjunto acotado de fotografías y ajustar las cotas de tokens por imagen con los `usage` obtenidos (T0-c)
  - [ ] 12.4 Informe con modelo, tokens, costos estimado y calculado, y resultados por caso, sin presentar los resultados simulados como validación real
  - _Requisitos: 3.1, 3.2, 3.6, 5.3, 7.1, 7.5, 7.9, 8.4, 8.7_

- [x] 13. Refinamiento a partir de las pruebas reales (3 de diciembre de 2026)
  - [x] 13.1 Configuración validada: resolución mínima 128 × 128, recomendada 640 × 480, `salida_max` 2048 y `razonamiento_max` 1024 (valores por defecto, plantilla de configuración, documentación y pruebas)
    - _Requisitos: 1.4, 2.1, 3.8_
  - [x] 13.2 Comparador: atributos de clasificación configurables (`familia`), agrupación de evidencias con procedencia, accesorios separados y `posible_cambio_de_placa`
    - _Requisitos: 4.14, 6.8, 6.9, 5.11_
  - [x] 13.3 Gemini Decision con exactamente dos opciones, sin «ninguna de las anteriores»; condiciones de invocación (mismo conflicto sobre la misma foto); empate exacto no utilizable
    - _Requisitos: 5.1, 5.2, 5.4, 5.5_
  - [x] 13.4 Sesiones independientes, botones «Agregar foto de esta misma placa» e «Identificar otra placa» (es/en), endpoint `separar` que reutiliza respuestas sin consultas nuevas, y sin solicitar más fotos al alcanzar el máximo
    - _Requisitos: 5.5, 5.10, 5.11, 5.12_
  - [x] 13.5 Prompt: transcripción literal frente a inferencia de identidad, sin inventar SKU, revisiones ni códigos, y accesorios solo en `accesorios_visibles`
    - _Requisitos: 3.15, 3.16_
  - [x] 13.6 Diagnóstico: `finishReason`, motivo y detalle del JSON inválido, y solicitudes intentadas frente a facturadas en el control de llamadas
    - _Requisitos: 7.10, 7.11_
  - [x] 13.7 Pruebas: se actualizaron solo las expectativas afectadas, se agregaron regresiones y se reutilizaron las respuestas reales registradas (`test/fixtures/respuestas-reales.json`) sin inferencias nuevas
    - _Requisitos: 8.6_

## Pendientes que bloquean tareas

- Tarea 12: autorización de la usuaria, presupuesto global, número de llamadas, cuenta de pago y conjunto de fotografías.
- Valores de configuración (tarea 3): si no se fijan antes, se usan valores iniciales prudentes marcados como provisionales en el archivo de configuración.

## Registro de ejecución (2 de diciembre de 2026)

Ajustes operativos aprobados e incorporados:

- Tarea 5: el presupuesto global de llamadas reales se guarda en un diario persistente encadenado por hash (`data/real-calls-ledger.jsonl`, sin base de datos). Un reinicio reconstruye el saldo; una reserva sin liquidar cuenta como gastada. Si el diario falta, está alterado, truncado o no corresponde a la autorización, las llamadas reales quedan bloqueadas. USD y número de llamadas se reservan de forma atómica.
- Tarea 9: punto de control automático. Pasó (100 pruebas del servidor) y se continuó con 10 y 11.
- Tras la tarea 11: recorrido integral navegador → backend → presentación con proveedores simulados (`npm run e2e`, 13 pruebas) y prueba de humo en Edge sin interfaz.
- Tareas 12.1 y 12.2 implementadas con el SDK oficial y sin llamadas reales.
- Precisiones: fallo de proveedor con el otro modelo viendo placa y candidato da `provisional`; tarifas aplicadas por millón de tokens; advertencias de calidad de imagen (`advertencias_imagen`) dentro del contrato estructurado.

Resultado de las comprobaciones finales: `npm run typecheck` sin errores; `npm test` 138 pruebas (shared 9, server 100, web 29); `npm run e2e` 13 pruebas. Todas aprobadas.

Actualización posterior: resolución mínima 256 × 480 por lado (recomendada 640 × 480, con advertencia); registro estructurado en `logs/`; corrección del rechazo HTTP 400 del esquema de respuesta («too many states»). El punto de control de cada tarea se ejecuta con `scripts\punto-control.ps1` (también desde el hook `PostTaskExec`). Validación vigente: 177 pruebas aprobadas.

Refinamiento (tarea 13): validación vigente de 217 pruebas aprobadas (shared 14, server 153, web 36, e2e 14), sin inferencias reales. El diario de llamadas reales y el presupuesto se conservan.
