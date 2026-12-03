# Plan de implementación: Fiabilidad de la identificación visual (visual-identification-reliability)

*Estado: APROBADO con ajustes (3 de diciembre de 2026). E1 completado; E2–E5 diferidos para una sesión posterior. Ver «Registro de ejecución».*

Referencias: `bugfix.md` y `design.md` de esta Spec.

Criterios del plan:

- Cada tarea produce algo comprobable y cita los criterios que cubre.
- Las tareas 1 a 6 no hacen llamadas reales. La tarea 7.1 usó el presupuesto autorizado (USD 10, sin sublímite de intentos, dentro del saldo global). E2–E5 están diferidos y requieren una nueva decisión antes de cualquier llamada.
- Se reutilizan los scripts, hooks y la Skill de revisión existentes: `scripts\validar.ps1`, `scripts\punto-control.ps1`, `scripts\verificar-specs.ps1`, `scripts\autorizar-publicacion.ps1`, `scripts\desplegar-local.ps1` y la Skill `spec-review`. No se crean scripts temporales que dupliquen sus funciones.
- Las 284 pruebas vigentes al cierre de E1 se conservan. Solo se ajustan expectativas que dependan de un cambio aprobado.

---

- [x] 1. Verificación documental y del SDK (sin llamadas)
  - [x] 1.1 Verificar en la documentación oficial y en los tipos de `@google/genai` instalado el parámetro de razonamiento de `models.generateContent` (V1), su compatibilidad con `thinkingBudget` por modelo (V2) y cómo se informa el razonamiento en `usageMetadata` (V3), para `gemini-3.5-flash-lite` y `gemini-3.8-flash`
    - Comprobación: tabla de compatibilidad por modelo en `design.md` §2 con fuente y fecha; los puntos no verificables se marcan como pendientes
  - [x] 1.2 Actualizar `design.md` §2 y §3 según lo verificado, eliminando los modos que no existan
    - Comprobación: `scripts\verificar-specs.ps1` sin errores
  - _Requisitos: 2.1, 2.9_

- [x] 2. Instrumentación sin cambio de comportamiento
  - [x] 2.1 Agregar a `RegistroConsulta` y al evento `inferencia_fin` los campos opcionales `razonamiento_config`, `salida_max` y `huella_parametros`, y mostrarlos en el diagnóstico legible
    - Comprobación: pruebas de contrato y de diagnóstico; los resultados anteriores siguen validando
  - [x] 2.2 Ampliar `test/fixtures/respuestas-reales.json` con las respuestas de la sesión `f6345241`, reutilizando el script de fixtures existente
    - Comprobación: las respuestas truncadas se reconocen como `json_invalido` con `MAX_TOKENS`
  - _Requisitos: 2.2, 3.1, 3.6_

- [x] 3. Configuración de razonamiento por modelo (antes de la política de truncamiento)
  - [x] 3.1 Sección `razonamiento` de la configuración, con `niveles_admitidos`, `modo` y `salida_max_techo` (4096), validada al iniciar, y actualización de la plantilla `pruebas-reales\config-real.ejemplo.json`
  - [x] 3.2 `GeminiProvider` traduce el modo al campo `thinkingConfig` verificado en la tarea 1, sin condiciones por nombre de modelo
  - [x] 3.3 Pruebas: se rechaza un nivel no admitido; el parámetro enviado coincide con el modo configurado (SDK sustituido por un doble)
  - _Requisitos: 1.3, 2.1, 3.9_

- [x] 4. Política ante `MAX_TOKENS`
  - [x] 4.1 Clasificar `respuesta_truncada` y calcular el ajuste del reintento con la configuración de la tarea 3 (menor nivel admitido, o mayor `salida_max` hasta el techo)
  - [x] 4.2 Comparar `huella_parametros` y descartar un reintento por truncamiento con parámetros idénticos, conservando los reintentos acotados ante errores transitorios
  - [x] 4.3 Reservar el costo del reintento con los parámetros ajustados
  - [x] 4.4 Pruebas con `MockProvider` y las respuestas truncadas reales: sin ajuste posible no hay reintento; con ajuste hay uno solo y con parámetros distintos; el presupuesto agotado lo impide; un error transitorio se sigue reintentando
    - Comprobación: las pruebas del orquestador y del presupuesto existentes siguen aprobadas
  - _Requisitos: 1.2, 2.3, 3.6_

- [x] 5. Diario presupuestario: límite sobre intentadas y un único escritor
  - [x] 5.1 `disponible().llamadas` se calcula con las intentadas; las facturadas o potencialmente facturables se siguen informando por separado; el diario existente no se reinicializa
  - [x] 5.2 Bloqueo exclusivo `<ledger>.lock` con pid y propósito; recuperación de un bloqueo abandonado; liberación al cerrar
  - [x] 5.3 Pruebas con diario temporal: el límite se aplica a intentadas; dos instancias no reservan a la vez; un bloqueo de pid inexistente se recupera; un diario real existente se lee igual que antes
  - _Requisitos: 1.7, 1.8, 2.10, 2.11, 3.6_

- [x] 6. Arnés de experimentos
  - [x] 6.1 Comando `experimento` en `packages/server` que lee una definición, exige el bloqueo del diario (servidor real detenido), aplica el tope autorizado (USD 10, sin sublímite de intentos, limitado por el saldo global) y registra por intento en `logs/experimentos/`
  - [x] 6.2 Envía las fotos de `pruebas-reales/fotos/` sin nombre de archivo ni identidad esperada; lee `expected_boards.json` solo para evaluar
  - [x] 6.3 Resumen por variante: validez, `finishReason`, duración, tokens, costo con uso, identidad propuesta frente a la esperada y señal `identidad_no_respaldada`
  - [x] 6.4 Pruebas con `MockProvider` y diario temporal: respeta el tope, se niega con el diario no fiable o en uso, no modifica el diario real y la solicitud no contiene la identidad esperada
    - Comprobación: no se ejecuta ninguna llamada real en las pruebas
  - _Requisitos: 2.4, 2.5, 2.11, 3.6, 3.9_

- [ ] 7. Experimentos reales E1 y E2 (E1 completado; E2 diferido)
  - [x] 7.1 E1: control frente a nivel de razonamiento, un modelo a la vez, tres repeticiones
  - [ ] 7.2 E2: `salida_max` con el mejor modo de E1 — **DIFERIDA para una sesión posterior; no ejecutar sin nueva decisión**
  - [x] 7.3 Informe de E1 con los resultados y la configuración provisional, sin presentarlos como garantía
    - Comprobación: `logs/experimentos/E1-informe.md`; 149 intentos y USD 0.58471685 conciliados con el diario
  - _Requisitos: 2.4, 2.5, 2.9_

- [ ] 8. Experimentos reales E3 y E4 (coherencia entre identidad y evidencia) — **DIFERIDOS**
  - [ ] 8.1 E3: orden del esquema (evidencia antes de identidad) — **DIFERIDA para una sesión posterior**
  - [ ] 8.2 E4: instrucción de `null` ante evidencia insuficiente — **DIFERIDA para una sesión posterior**
  - [ ] 8.3 Informe comparativo contra el control, incluidos los casos con respuesta registrada correcta — **DIFERIDO; depende de E3–E4**
  - _Requisitos: 2.4, 2.6, 2.7, 2.8_

- [ ] 9. Señal informativa de coherencia entre identidad y evidencia (E5) — **DIFERIDA**
  - [ ] 9.1 Hallazgo `identidad_no_respaldada` como función pura, con umbral configurable en `comparacion`, solo informativo: no cambia candidatos, estados ni arbitraje — **DIFERIDA para una sesión posterior**
  - [ ] 9.2 E5: calcular la señal sobre las respuestas de los experimentos y comparar con `expected_boards.json`; informar falsos positivos y aciertos, sin afirmar que detecta «Yukon Host» si sus evidencias lo justifican — **DIFERIDA para una sesión posterior**
  - [ ] 9.3 Pruebas deterministas con las respuestas registradas: la señal es reproducible y ningún estado ni identidad existente cambia — **DIFERIDA para una sesión posterior**
    - Comprobación: no cambia ninguna expectativa existente
  - _Requisitos: 1.4, 1.5, 2.6, 2.7, 3.2, 3.8_

- [ ] 10. Adopción y cierre
  - [ ] 10.1 Aplicar la configuración y el prompt ganadores y, si se confirma, la estimación sin doble conteo
  - [ ] 10.2 Actualizar la documentación afectada de forma puntual (`design.md` de la Spec base y README)
  - [ ] 10.3 Ejecutar `scripts\punto-control.ps1` y confirmar que se conservan las 284 pruebas vigentes más las nuevas
  - [ ] 10.4 Revisar con la Skill `spec-review`, publicar con `scripts\autorizar-publicacion.ps1` solo con autorización de la usuaria y desplegar con `scripts\desplegar-local.ps1 -Modo diagnostico`
  - _Requisitos: 2.9, 3.1, 3.2, 3.3, 3.4, 3.5, 3.7, 3.10_

## Pendientes que bloquean tareas

- Ningún pendiente bloquea el cierre de E1.
- E2–E5 están diferidos por decisión de la usuaria y no deben ejecutarse en este cierre.
- No se autorizan nuevas inferencias reales hasta una nueva decisión explícita.

## Registro de ejecución

- 3 de diciembre de 2026: ajustes de la aprobación incorporados en `bugfix.md`, `design.md` y este plan. Tarea 1.1 parcial: referencia oficial de `generateContent` verificada (design.md §2); falta confirmar los tipos del SDK instalado. Dos comandos básicos consecutivos (`Write-Output`, `cmd /c echo`) terminaron sin salida ni archivo: se detuvo el uso de la terminal según la instrucción de la usuaria. No se modificó código ni el diario.
- 3 de diciembre de 2026, cierre de E1: tarea 7.1 completada. Sondeo y ejecución completa: 149 intentos, 147 cargos, 2 liberaciones y USD 0.58471685, conciliados con el diario solo en lectura. Se adopta provisionalmente Flash MEDIUM; Flash-Lite conserva el control. E2–E5 quedan diferidos y las tareas no realizadas permanecen sin marcar.
- 3 de diciembre de 2026, punto de control: la primera ejecución detectó dos expectativas antiguas de razonamiento; se corrigieron. La reejecución no llegó a iniciarse por un fallo de la terminal (código `-1`, sin nueva entrada de validación). No se publicó ni desplegó.