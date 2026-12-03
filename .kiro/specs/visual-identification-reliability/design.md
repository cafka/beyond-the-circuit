# Diseño del arreglo: Fiabilidad de la identificación visual (visual-identification-reliability)

*Estado: APROBADO con ajustes; E1 completado y E2–E5 diferidos por decisión de la usuaria (3 de diciembre de 2026). Referencias: `bugfix.md` de esta Spec, Spec `visual-identification` (`design.md` §5, §6, §9) y commit `8ba2d97`.*

## 1. Análisis de causas

| Síntoma | Causa probable | Estado |
|---|---|---|
| Flash-Lite con `MAX_TOKENS` en dos intentos | El razonamiento (1745 y 1807 tokens) consume el límite compartido de 2048. El valor `thinkingBudget: 1024` no lo acotó | Hipótesis, a verificar (§3, E1) |
| Segundo intento idéntico | `Orquestador` reintenta por clase de error, sin comparar parámetros ni mirar `finishReason` | Confirmada en el código y en el diagnóstico |
| Un solo parámetro para todos los modelos | `GeminiProvider.configuracion()` envía siempre `thinkingBudget` | Confirmada en el código |
| «Yukon Host» con rasgos de otra placa | El esquema pide `modelo_comercial` antes que la evidencia y nada contrasta nombre y evidencia | Hipótesis, a medir (§4, E3 y E4) |
| Estimado 0,0095 USD frente a 0,0056 USD calculado | Doble conteo de razonamiento en la estimación | Confirmada con el uso; la corrección depende de §3 |

La causa del truncamiento se separa de la causa de la identidad errónea: la primera es de configuración y de política de reintentos, la segunda de coherencia del contrato.

## 2. Verificaciones previas (sin llamadas)

Hechos de la documentación oficial (https://aistudio.google.com/docs/thinking, 3 de diciembre de 2026):

| Modelo | Razonamiento por defecto | Niveles admitidos |
|---|---|---|
| `gemini-3.5-flash-lite` | `minimal` | `minimal`, `low`, `medium`, `high` |
| `gemini-3.8-flash` | `medium` | `low`, `medium`, `high` (sin `minimal`) |

- `max_output_tokens` incluye el razonamiento y es un corte estricto; se facturan los tokens de razonamiento ya generados.
- La documentación recomienda bajar el nivel antes que fijar un límite pequeño.

Verificado en la referencia oficial de `generateContent` (https://aistudio.google.com/api-reference/generate-content, 3 de diciembre de 2026), sin llamadas:

- `generationConfig.thinkingConfig` admite `includeThoughts`, `thinkingBudget` (entero, «número de tokens de razonamiento que el modelo debería generar») y `thinkingLevel` (enumeración `THINKING_LEVEL_UNSPECIFIED`, `MINIMAL`, `LOW`, `MEDIUM`, `HIGH`, `XHIGH`).
- `thinkingLevel` se recomienda para Gemini 3 o posteriores; con modelos anteriores devuelve error. Configurar `thinkingConfig` en un modelo sin razonamiento devuelve error.
- La referencia no indica si `thinkingBudget` es un límite estricto ni qué ocurre si se envían ambos campos. Los 1745 y 1807 tokens observados con `thinkingBudget` 1024 indican que no actuó como límite estricto en `gemini-3.5-flash-lite`. Los niveles admitidos por modelo provienen de la guía de razonamiento (tabla anterior), no de la referencia de `generateContent`.

Resuelto (tarea 1.1, 3 de diciembre de 2026), sin llamadas. Fuente: `@google/genai` 3.6.1 instalado (versión leída de su `package.json`), enumeración `ThinkingLevel` obtenida importando el paquete en Node y uso tipado compilado con `tsc --noEmit` en `packages/server/src/proveedores/thinking-types.check.ts` (incluye un control negativo con `@ts-expect-error` que demuestra que `ThinkingConfig` no es laxo).

| Punto | `gemini-3.5-flash-lite` | `gemini-3.8-flash` |
|---|---|---|
| V1. Parámetro en el SDK 3.6.1 | `config.thinkingConfig.thinkingLevel` de tipo `ThinkingLevel`; valores `THINKING_LEVEL_UNSPECIFIED`, `MINIMAL`, `LOW`, `MEDIUM`, `HIGH`, `XHIGH`. Compila. | Igual (los tipos no distinguen modelo). |
| V1. Niveles admitidos por el modelo | `minimal`, `low`, `medium`, `high` (guía de razonamiento); aceptación confirmada en E1. | `low`, `medium`, `high`; `minimal` rechazado con HTTP 400; aceptación confirmada en E1. |
| V2. `thinkingBudget` | Admitido por los tipos y por la API. No actuó como límite estricto: se observaron más de 1024 tokens de razonamiento. | Admitido por los tipos y por la API. `thoughtsTokenCount` puede omitirse con este modo. |
| V2. Nivel y presupuesto a la vez | Los tipos lo permiten, pero no se probó y la configuración los mantiene excluyentes. | Igual: no se probó y no se envían juntos. |
| V3. Razonamiento en `usageMetadata` | `thoughtsTokenCount?: number` existe y E1 lo informó en los modos con razonamiento visible; otros niveles pueden omitirlo. | El campo existe; E1 lo informó con `MEDIUM` y pudo omitirlo con `LOW` o presupuesto. |

Los tipos del SDK solo prueban que la petición se puede construir; no prueban qué acepta cada modelo. Texto original de la tarea pendiente, conservado como referencia: confirmar en los tipos del SDK instalado el nombre del campo (`thinkingLevel`) y los valores de su enumeración. El acceso de lectura a `node_modules` está bloqueado por `.kiroignore`, por lo que se comprueba compilando (`tsc --noEmit`) un uso tipado del campo. La compatibilidad de cada nivel con cada modelo se confirma en el experimento E1, con un intento por variante antes de repetir.

Confirmado en el sondeo E1 (3 de diciembre de 2026, dos rondas, foto 5; ver `logs/experimentos/E1-sondeo-analisis.md`): `gemini-3.8-flash` rechaza `MINIMAL` con HTTP 400 `INVALID_ARGUMENT` («Thinking level MINIMAL is not supported for this model. Please retry with other thinking level.»), sin cargo; acepta `LOW`, `MEDIUM` y `thinkingBudget` 1024. En `gemini-3.8-flash`, `thoughtsTokenCount` solo se informó con `MEDIUM`; con `LOW` y con presupuesto 1024 no se informó, por lo que el costo calculado de esas variantes puede estar subestimado. `gemini-3.5-flash-lite` aceptó `MINIMAL`, `LOW` y `thinkingBudget` 1024. La ejecución completa confirmó `HIGH` y `MEDIUM` en ambos modelos; `HIGH` truncó 12 de 15 respuestas por modelo. No se probó el envío simultáneo de nivel y presupuesto.

Estado de V1 a V3 tras E1: `gemini-3.8-flash` acepta `LOW`, `MEDIUM`, `HIGH` y `thinkingBudget` 1024, y rechaza `MINIMAL`; `gemini-3.5-flash-lite` acepta `MINIMAL`, `LOW`, `MEDIUM`, `HIGH` y `thinkingBudget` 1024. El envío simultáneo de nivel y presupuesto no se probó y el diseño continúa excluyéndolo. `thoughtsTokenCount` puede omitirse con Flash en LOW o presupuesto, por lo que el costo calculado puede subestimar esas variantes. E1 confirmó el uso de `thinkingLevel` con `generateContent`; no quedan verificaciones de ejecución abiertas necesarias para la configuración provisional.

## 3. Control de razonamiento por modelo

Se agrega una sección de configuración declarativa por identificador de modelo. El código no contiene condiciones por nombre de modelo.

```ts
interface RazonamientoModelo {
  /** Valores que el modelo admite, verificados en §2. */
  niveles_admitidos: string[];
  /** Configuración que se envía. Una sola de las dos formas. */
  modo: { tipo: "nivel"; nivel: string } | { tipo: "presupuesto"; tokens: number } | { tipo: "omitir" };
  /** Techo configurable para el reintento por truncamiento. */
  salida_max_techo: number;
}
// config.razonamiento: Record<modelo, RazonamientoModelo>
```

- `validarConfig` rechaza al iniciar un nivel que no esté en `niveles_admitidos` o una combinación de `modo` no admitida.
- `GeminiProvider` traduce `modo` al parámetro del SDK. Resultado de la verificación (§2): las tres formas existen en el SDK 3.6.1, por lo que se conservan y no se elimina ningún modo.
  - `nivel`: usa los nombres de la enumeración del SDK (`MINIMAL`, `LOW`, `MEDIUM`, `HIGH`). `XHIGH` existe en el SDK pero estos dos modelos no lo admiten según la guía, y `validarConfig` lo rechaza. `gemini-3.8-flash` no admite `MINIMAL`.
  - `nivel` y `presupuesto` son excluyentes en nuestra configuración: nunca se envían juntos, porque su aceptación conjunta en ejecución no está verificada (aunque compile).
  - `omitir`: no envía `thinkingConfig`; rige el comportamiento por defecto del modelo.
  - `presupuesto` se conserva solo por compatibilidad y como control en E1, porque no limitó el razonamiento de `gemini-3.5-flash-lite`.
- `razonamiento_max` queda como valor de compatibilidad solo para `modo: presupuesto`. La estimación de salida usa `salida_max` cuando se confirme que incluye el razonamiento (criterio 2.9). El cambio se hace al final y con los datos de los experimentos, y se mantiene la cota conservadora actual hasta entonces.
- `RegistroConsulta` y el evento `inferencia_fin` agregan `razonamiento_config` (modo y valor enviado), `salida_max` y `huella_parametros` (hash de modelo, razonamiento, `salida_max` y prompt). Los campos son opcionales para no invalidar registros anteriores; `schema_version` no cambia.

## 3 bis. Diario presupuestario: límite e exclusividad (criterios 2.10 y 2.11)

- **Límite sobre intentadas.** `LedgerReal.disponible().llamadas` pasa a ser `max_calls − intentadas`. `facturadas` (reservas no liberadas, incluidas las potencialmente facturables como tiempos agotados) se sigue informando por separado en `EstadoLedger`, en el diagnóstico y en el registro. El diario existente no se reinicializa ni se reescribe: el recuento se reconstruye con las líneas ya escritas. Esto revierte la decisión del bloque anterior que aplicaba el límite a las facturadas.
- **Un único escritor.** Al abrir el diario para escribir, `LedgerReal` crea un archivo de bloqueo junto al diario (`<ledger>.lock`, creación exclusiva con `flag: "wx"`) con pid, fecha y propósito (`servidor` o `experimento`). Si ya existe y su pid está vivo, el diario queda en modo bloqueado (`fiable: false`, `motivo: diario_en_uso`) y no se permite ninguna reserva. Si el pid no existe, el bloqueo se considera abandonado, se registra y se reemplaza. El bloqueo se libera al cerrar el proceso (`exit`, `SIGINT`, `SIGTERM`). Consecuencia operativa: el arnés experimental exige que el servidor real esté detenido, o se niega a ejecutar; `desplegar-local.ps1` detiene el servidor antes de iniciar otro.
- Pruebas con diario temporal: dos instancias sobre el mismo archivo no pueden reservar a la vez; un bloqueo de pid inexistente se recupera; el límite se aplica a intentadas.

## 4. Política ante `MAX_TOKENS` (criterio 2.3)

Se implementa después de la configuración de razonamiento por modelo (§3), porque el ajuste del reintento depende de los niveles admitidos por cada modelo.

En `Orquestador.consultarUna`, tras validar la respuesta:

1. Si `finishReason === "MAX_TOKENS"`, la respuesta se clasifica como `respuesta_truncada` (subtipo de `esquema_invalido`) y se registra con `finishReason` y tokens de razonamiento.
2. Se calcula un ajuste para el reintento, en este orden, por modelo y según su configuración:
   a. Bajar un nivel de razonamiento si `modo` es `nivel` y existe un nivel inferior admitido.
   b. Si no, subir `salida_max` hasta `salida_max_techo` (por ejemplo, el doble, sin pasar del techo).
3. Si no hay ajuste posible, no hay reintento: se registra `respuesta_truncada` y se sigue con el otro modelo (`proveedor_fallido`).
4. Si hay ajuste, el reintento es único para truncamientos y su `huella_parametros` difiere de la del intento anterior. El orquestador compara huellas y descarta un reintento por truncamiento que repita los parámetros.
5. La reserva presupuestaria del reintento usa el costo estimado con los parámetros ajustados. Si no cabe, no se ejecuta (`presupuesto_agotado`).

Las demás clases de error conservan su política actual: los errores transitorios (5xx, red, tiempo agotado) mantienen sus reintentos acotados, aunque la huella sea igual, porque la causa no depende de los parámetros. La prohibición de reintentos idénticos aplica a `MAX_TOKENS` y a las respuestas que no validan por truncamiento. Las pruebas usan `MockProvider` con respuestas truncadas reales (fixtures, §6).

## 5. Coherencia entre identidad y evidencia

Dos palancas, ambas genéricas. Se miden antes de adoptarlas (§6).

**5.1 Orden y formulación del contrato (candidatas a experimento).** Las variantes mantienen el mismo conjunto de campos y el mismo `schema_version`:

- Orden de propiedades del esquema: `evidencia_visual` y `datos_dudosos` antes de `fabricante`, `familia` y `modelo_comercial`, de modo que el modelo registre lo que observa antes de proponer un nombre. Cambiar solo el orden no altera el contrato Zod, pero se verifica que el validador y el JSON Schema sigan alineados.
- Texto del prompt: pedir que `modelo_comercial` sea `null` si los rasgos listados no bastan para distinguir el producto de otros similares, e indicar que la evidencia en contra de una identidad se declara en `contradicciones`. Sin nombres de placas ni ejemplos de fabricantes.

**5.2 Comprobación en el comparador (hallazgo `identidad_no_respaldada`).** Función pura que, para cada observación con `modelo_comercial` no nulo, decide si hay respaldo:

- Respaldo textual: algún `rasgo` de `evidencia_visual` contiene los tokens significativos del nombre propuesto (misma normalización que `compararValores`, §6.2 de la Spec base).
- Respaldo inferido: existe una evidencia que empieza por «Inferred:» y un `datos_dudosos` sobre `modelo_comercial`.
- Sin respaldo: hallazgo `identidad_no_respaldada` con el valor y la observación de origen.

Efecto (criterio 2.6): **solo informativo**. El hallazgo se registra y se mide, pero no modifica el candidato razonable, el estado ni el arbitraje. La coincidencia textual y la evidencia inferida no prueban que la identidad sea correcta: un nombre impreso mal leído coincide consigo mismo, y una inferencia equivocada puede venir con su propia justificación. Por eso la señal no puede rechazar ni aceptar identidades. El caso «Yukon Host» se usa como dato de evaluación: si las evidencias que declaró el modelo justifican ese nombre, la señal no lo marcará y no se afirmará lo contrario.

Uso como condición de aceptación: queda fuera de esta Spec salvo que los experimentos (§6, E5) muestren, sobre las cinco fotos y sus repeticiones, que la señal no marca ninguna identidad correcta. Aun en ese caso se propondrá a la usuaria antes de activarla. La regla no usa listas por placa y su umbral es configuración en `comparacion`.

Estados: sin cambios respecto de la Spec base. Si ningún modelo propone candidato, `placa_desconocida` con solicitud de evidencia. No se fuerza ninguna identificación.

## 6. Experimentos controlados

### 6.1 Arnés

Un único comando versionado, `npm run experimento -w @btc/server -- <definicion.json>`, lee una definición de experimento (`pruebas-reales/experimentos/*.json`, sin claves). Reutiliza `GeminiProvider`, `BudgetGuard`, el diario persistente, el registro y las tarifas existentes. No crea otro mecanismo de presupuesto. Cada ejecución:

- Comprueba la política real y el diario (si no es fiable, se niega a ejecutar) y lee el saldo restante sin modificarlo.
- Aplica un tope propio de USD y de intentos, que no puede superar el saldo global, y se detiene al alcanzarlo.
- Guarda en `logs/experimentos/<id>.jsonl` una línea por intento y un resumen `.md`, con la respuesta cruda solo en modo diagnóstico local.
- Calcula por variante: JSON válido (%), `finishReason`, duración (media y máximo), tokens de entrada, salida y razonamiento, costo calculado con uso, y la identidad propuesta con su evidencia.
- Escribe en consola y en `logs/experimentos/<id>-actividad.txt` una traza en tiempo real (`inicio` antes de cada consulta, `esperando` cada 5 s mientras está pendiente, `fin`, errores, `tiempo_agotado` y `parada`, con progreso n/total, costos y saldos). El tiempo máximo de cada consulta se impone con una carrera contra el timeout, y SIGINT cierra con `parada: interrupcion` tras escribir el resumen.

Es una herramienta de desarrollo local: no se expone en la API ni en la interfaz.

### 6.2 Protocolo

- Una variable por experimento y una base común (la configuración actual) como control, con la misma imagen y el mismo prompt.
- Fotografías: las cinco de `pruebas-reales/fotos/` (1 Arduino Uno R3, 2 Google Coral Dev Board Micro, 3 Arduino Nano ESP32, 4 Raspberry Pi 5, 5 Pimoroni Motor 2040). El arnés lee `expected_boards.json` solo al evaluar, después de recibir la respuesta. El nombre del archivo enviado, el prompt y los metadatos de la solicitud no contienen ni el número ni la identidad esperada.
- Progresión: cada variante empieza con un intento sobre la foto 5. Si falla por validez o por parámetro no admitido, se descarta sin repetir. Las que pasan se repiten y se prueban en las cinco fotos. No se combinan variantes ya descartadas.
- Tres repeticiones por variante finalista para medir variabilidad. Tamaño pequeño a propósito: el objetivo es descartar configuraciones inservibles, no estimar tasas.
- Orden: E1 antes que E2, E2 antes que E3. Cada experimento se detiene si el anterior no aporta una variante válida.
- Las respuestas históricas no validan un prompt nuevo (E3, E4): solo se usan para pruebas deterministas de reglas.
- Tope autorizado: USD 10 en total, sin sublímite de intentos, también limitado por el saldo global restante (USD y los 500 intentos totales). El tope efectivo es el mínimo entre la definición, la autorización y el saldo global. El arnés se detiene al alcanzar cualquiera de ellos.

| Id | Variable | Variantes | Modelo | Pregunta |
|---|---|---|---|---|
| E1 | Parámetro de razonamiento | Control (`thinkingBudget` 1024); `thinkingLevel` según los niveles admitidos de cada modelo | Flash-Lite, luego Flash | ¿Qué parámetro limita realmente el razonamiento y cuánto cuesta? |
| E2 | `salida_max` con el mejor modo de E1 | 2048, 3072, 4096 | El modelo con truncamientos | ¿Qué margen elimina `MAX_TOKENS` sin pagar de más? |
| E3 | Orden del esquema | Orden actual; evidencia antes de identidad | Ambos | ¿Mejora la coherencia entre nombre y evidencia? |
| E4 | Texto del prompt | Actual; con la instrucción de `null` ante evidencia insuficiente | Ambos | ¿Reduce propuestas sin respaldo sin perder aciertos? |
| E5 | Señal `identidad_no_respaldada` (sin llamadas) | Se calcula sobre todas las respuestas de E1 a E4 | — | ¿Marca alguna identidad correcta? ¿Marca las incorrectas? |

Estimación de gasto a partir del diagnóstico: unos USD 0,003 a 0,006 por consulta. Con la progresión descrita, el plan queda en el orden de 80 a 110 intentos y unos USD 0,5 a 1,0, muy por debajo del tope autorizado (USD 10, que es un techo y no una meta). Se recalcula con el saldo real antes de ejecutar.

### 6.3 Criterios de aceptación de una variante

Una variante pasa si, frente al control y con la misma imagen:

- JSON válido en todas las repeticiones, sin `MAX_TOKENS`.
- No empeora la identidad ni la evidencia en los casos con respuesta ya registrada correcta.
- Duración y costo por consulta no superan el 150 % del control, salvo que corrija un fallo de validez.
- Para E3 y E4: reduce o mantiene las propuestas sin respaldo, y no convierte en `null` identidades que antes tenían respaldo.

Los umbrales son propuestas para discutir en la revisión, no valores calibrados.

### 6.4 Reutilización sin inferencias

Se agregan a `packages/server/test/fixtures/respuestas-reales.json` las respuestas de la sesión `f6345241` (dos truncadas de Flash-Lite y la de Flash con «Yukon Host»), extraídas del registro con el script de fixtures ya existente. Con ellas se prueban sin llamadas: validación de truncadas con detalle, política ante `MAX_TOKENS`, comparador y `identidad_no_respaldada` (§5.2), y la no regresión de los casos ya identificados.

### 6.5 Resultado y cierre de E1

E1 quedó completado el 3 de diciembre de 2026. El sondeo (14 intentos) y la ejecución completa (135 intentos) suman 149 intentos, 147 cargos, 2 liberaciones y USD 0.58471685 cargados. La conciliación se hizo contra `data/real-calls-ledger.jsonl` solo en lectura; el diario global quedó en 187 intentadas, 179 cargadas, 8 liberadas y USD 0.66577805 gastados.

En la ejecución completa, `gemini-3.8-flash` con `thinkingLevel: MEDIUM` produjo 15/15 JSON válidos, 13 evaluaciones `si`, 2 `parcial` y ninguna `no`. En la Pimoroni Motor 2040 acertó las tres repeticiones, mientras el control falló las tres y LOW falló dos. MEDIUM tuvo 14.435 s de duración media, 26.667 s máxima y USD 0.00571 de costo medio: fue más lento y más caro que el control. Se adopta por prioridad de exactitud como configuración **provisional y específica del modelo**, no como garantía.

Ninguna variante de `gemini-3.5-flash-lite` mejoró de forma suficiente la exactitud y la validez para declararse ganadora. Se conserva el control con presupuesto 1024. `HIGH` truncó 12 de 15 respuestas en ambos modelos con `salida_max: 2048`. La señal `identidad_no_respaldada` continúa solo informativa porque los rasgos `Inferred:` pueden crear respaldo circular.

E2–E5 quedan diferidos por decisión de la usuaria. No se probaron otros valores de `salida_max`, cambios de esquema o prompt, ni la activación de la señal. Informe: `logs/experimentos/E1-informe.md`.

## 7. Compatibilidad y riesgos

| Riesgo | Mitigación |
|---|---|
| Un nivel de razonamiento menor reduce la calidad de la identificación | E1 comparó identidad y evidencia, no solo validez; MEDIUM se adopta provisionalmente por exactitud |
| La documentación leída es de otra API | E1 confirmó `thinkingLevel` con `generateContent`; la configuración rechaza niveles no admitidos |
| `identidad_no_respaldada` produce falsos positivos | Sigue solo informativa; E1 mostró respaldo circular y E5 está diferido, con 284 pruebas como control |
| Gasto de los experimentos | Tope propio, parada automática, diario sin reinicializar y revisión del plan antes de ejecutar |
| Variabilidad de los modelos | Tres repeticiones y control común. Los resultados se presentan como evidencia, no como garantía |
| Contrato versionado | Campos nuevos opcionales; `schema_version` sin cambios |

## 8. Trazabilidad

| Criterio | Sección de diseño |
|---|---|
| 1.1, 1.2, 2.3 | §4 |
| 1.3, 2.1, 2.2 | §3 |
| 1.4, 1.5, 2.6, 2.7, 2.8 | §5 |
| 1.6, 2.9 | §3 |
| 1.7, 1.8, 2.10, 2.11 | §3 bis |
| 2.4, 2.5 | §6 |
| 3.1 a 3.10 | §6.3, §6.4, §7 |

## 9. Decisiones abiertas

1. Fotografías, tope de gasto e intentos y techo de `salida_max`: resueltos por la usuaria (`bugfix.md`).
2. E1 está cerrado. Flash MEDIUM queda como configuración provisional por exactitud; Flash-Lite conserva su control porque E1 no justifica una ganadora.
3. E2–E5, incluidos los umbrales de §6.3 y cualquier evaluación adicional de `identidad_no_respaldada`, quedan diferidos para una sesión posterior.
4. Activar `identidad_no_respaldada` como condición de aceptación permanece fuera de esta Spec sin evidencia de E5 y propuesta explícita a la usuaria.
5. No se reemplaza ningún modelo en este cierre. Una sustitución requerirá evidencia adicional y una decisión explícita.
