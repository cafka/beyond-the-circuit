# Bugfix Requirements Document

*Bugfix Spec · Estado: APROBADA con ajustes; E1 completado y E2–E5 diferidos por decisión de la usuaria (3 de diciembre de 2026). Plan experimental autorizado: USD 10, sin sublímite de intentos.*

Contexto: Steering `architecture` (v1.3), Spec `visual-identification` y commit estable `8ba2d97`. Esta Spec no autoriza la implementación hasta que Design y Tasks sean aprobados.

## Introduction

En la última identificación real (una Pimoroni Motor 2040, imagen PNG de 842 × 722, sesión `f6345241`) el servicio devolvió un resultado `provisional` con `proveedor_fallido`. El modelo `gemini-3.5-flash-lite` agotó los tokens de salida en sus dos intentos y el modelo `gemini-3.8-flash` propuso un modelo comercial («Yukon Host») que no concuerda con las características físicas que él mismo describió.

La Spec busca causas generales y correcciones genéricas. No incorpora reglas por placa, por fabricante ni por nombre de modelo comercial.

## Evidencia registrada (`logs/ultimo-diagnostico.md`)

| Modelo | Intento | `finishReason` | Tokens de entrada | Tokens de salida | Tokens de razonamiento | Duración (ms) |
|---|---|---|---|---|---|---|
| gemini-3.8-flash | 0 | STOP | 1767 | 539 | no informado | 7257 |
| gemini-3.5-flash-lite | 0 | MAX_TOKENS | 1767 | 2033 | 1745 | 7778 |
| gemini-3.5-flash-lite | 1 | MAX_TOKENS | 1767 | 2027 | 1807 | 6601 |

Con `salida_max` 2048 y `razonamiento_max` 1024, el contenido útil de las respuestas truncadas fue de unos 290 a 300 tokens. El razonamiento consumió cerca del 85 % del límite. Los dos intentos fueron idénticos en parámetros y fallaron igual.

Hechos de la documentación oficial (https://aistudio.google.com/docs/thinking, leída el 3 de diciembre de 2026; la página describe la Interactions API con `thinking_level`):

- `max_output_tokens` incluye los tokens de razonamiento y corta de forma estricta. Si el modelo lo alcanza mientras razona, devuelve una salida truncada o vacía y se facturan igualmente los tokens de razonamiento. La documentación recomienda bajar `thinking_level` en lugar de fijar un límite pequeño.
- `gemini-3.5-flash-lite`: razonamiento activo por defecto en `minimal`; niveles `minimal`, `low`, `medium`, `high`.
- `gemini-3.8-flash`: razonamiento activo por defecto en `medium`; niveles `low`, `medium`, `high`. `minimal` no está admitido.
- La página no menciona `thinkingBudget`. El código actual envía `thinkingConfig: { thinkingBudget: razonamiento_max }` a ambos modelos (`packages/server/src/proveedores/gemini.ts`). Los 1745 y 1807 tokens observados superan el valor 1024 enviado: la causa más probable es que ese parámetro no limita el razonamiento de estos modelos. Es una hipótesis que debe verificarse (ver Design, §Verificaciones).

## Bug Analysis

### Current Behavior (Defect)

1.1 WHEN `gemini-3.5-flash-lite` razona más tokens que el margen disponible dentro de `salida_max` THEN the system recibe `finishReason: MAX_TOKENS` con el JSON truncado y la consulta cuenta como `esquema_invalido`.

1.2 WHEN una consulta termina con `MAX_TOKENS` THEN the system la reintenta con los mismos parámetros, de modo que el segundo intento falla por la misma causa y consume presupuesto sin posibilidad razonable de éxito.

1.3 WHEN se envía un parámetro de razonamiento THEN the system usa `thinkingBudget` para todos los modelos, sin verificar si cada modelo lo admite o lo respeta, y sin registrar qué configuración de razonamiento se envió en cada consulta.

1.4 WHEN un modelo propone un `modelo_comercial` THEN the system no comprueba si las evidencias visuales que el mismo modelo declaró respaldan esa identidad, y la acepta como candidato razonable aunque la evidencia no la sustente.

1.5 WHEN un modelo falla y el otro aporta un único candidato THEN the system presenta `provisional` con ese candidato sin señalar que depende de un solo modelo cuya identidad no tiene respaldo textual en sus propias evidencias.

1.7 WHEN se aplica el límite global de llamadas reales THEN the system lo compara con las solicitudes facturadas, de modo que las solicitudes intentadas y liberadas no consumen el cupo de 500.

1.8 WHEN el servidor y otro proceso local usan el mismo diario presupuestario THEN the system no impide escrituras concurrentes, que podrían romper la cadena de hash o reservar dos veces el mismo saldo.

1.6 WHEN el costo estimado de una consulta se compara con el costo real THEN the system suma `salida_max` y `razonamiento_max` (por ejemplo, un estimado de 0,009480 USD frente a 0,005613 USD calculados con uso), lo que sobrestima el máximo posible porque el límite de salida ya incluye el razonamiento.

### Expected Behavior (Correct)

2.1 WHEN se envía la configuración de razonamiento a un modelo THEN the system SHALL usar el parámetro que la documentación oficial y los tipos del SDK instalado admiten para ese modelo (nivel o presupuesto), declarado por modelo en la configuración, y SHALL rechazar al iniciar una combinación no admitida (por ejemplo, un nivel no soportado por el modelo) sin condicionar el código a nombres de modelo.

2.2 WHEN se registra una consulta THEN the system SHALL conservar la configuración de razonamiento enviada, `salida_max`, `finishReason`, los tokens de razonamiento y una huella de los parámetros, para poder comparar experimentos y detectar reintentos idénticos.

2.3 WHEN una consulta termina con `MAX_TOKENS` THEN the system SHALL NOT reintentarla con los mismos parámetros. SHALL reintentar como máximo una vez, y solo si el reintento modifica al menos un parámetro que reduce la causa (menor nivel de razonamiento o mayor `salida_max` dentro del techo configurado, inicialmente 4096) y el costo estimado cabe en el presupuesto. En caso contrario SHALL registrar `respuesta_truncada` y continuar con el otro modelo. Los reintentos acotados ante errores transitorios SHALL conservar su política actual.

2.4 WHEN se evalúa una configuración candidata de razonamiento o de prompt THEN the system SHALL compararla mediante experimentos controlados que modifiquen una sola variable por vez, con repeticiones, y SHALL registrar para cada variante validez del JSON, `finishReason`, duración, tokens de entrada, de salida y de razonamiento, costo calculado con uso y la identidad propuesta.

2.5 WHEN se realizan experimentos reales THEN the system SHALL ejecutarlos mediante el control presupuestario y el diario persistente existentes, con un límite de gasto y de intentos propio del experimento que no supere el saldo global restante, y SHALL detenerse al alcanzarlo. SHALL NOT reinicializar el diario.

2.6 WHEN se investiga la coherencia entre el `modelo_comercial` propuesto y las evidencias del mismo modelo THEN the system SHALL evaluar experimentalmente una señal genérica `identidad_no_respaldada` antes de usarla en cualquier decisión. La coincidencia textual o la presencia de una evidencia marcada como inferida SHALL NOT considerarse prueba de que la identidad es correcta, y su ausencia SHALL NOT considerarse prueba de que es incorrecta. Mientras no se demuestre con experimentos que no rechaza identidades correctas, la señal SHALL ser solo un hallazgo informativo y SHALL NOT modificar el candidato razonable ni el estado. THE system SHALL NOT afirmar que detecta la confusión «Yukon Host» si las evidencias que declaró el modelo la justifican.

2.7 WHEN las evidencias son insuficientes (ningún modelo propone un candidato razonable) THEN the system SHALL mantener `placa_desconocida` o `provisional` según corresponda, SHALL pedir evidencia adicional (salvo que se alcance el máximo de fotografías) y SHALL NOT forzar una identificación.

2.8 WHEN se mejora el prompt o el contrato THEN the system SHALL hacerlo sin introducir reglas, listas ni catálogos por placa, fabricante o nombre comercial, y SHALL conservar la transcripción literal, la inferencia marcada y la separación de accesorios.

2.10 WHEN se aplica el límite global de llamadas reales THEN the system SHALL compararlo con las solicitudes intentadas (500), SHALL conservar por separado el recuento de facturadas o potencialmente facturables, y SHALL NOT reinicializar el diario.

2.11 WHEN un proceso escribe en el diario presupuestario THEN the system SHALL garantizar que un único proceso escribe a la vez (servidor o arnés experimental), y un segundo proceso SHALL negarse a reservar mientras otro tenga el diario abierto para escritura.

2.9 WHEN el razonamiento queda limitado por la misma cota que la salida THEN the system SHALL estimar el costo máximo de salida con `salida_max` (que ya incluye el razonamiento), sin duplicarlo, una vez verificado con la documentación y con los datos de los experimentos.

### Unchanged Behavior (Regression Prevention)

3.1 WHEN se ejecuta la validación completa THEN the system SHALL CONTINUE TO aprobar las 217 pruebas existentes (typecheck, pruebas y e2e), modificando únicamente las expectativas que dependan de un cambio aprobado en esta Spec.

3.2 WHEN una placa ya se identifica correctamente (Raspberry Pi 5, Arduino Nano ESP32, Arduino Uno R3 y los casos con respuestas reales registradas) THEN the system SHALL CONTINUE TO producir el mismo estado y la misma identidad candidata.

3.3 WHEN se analizan varias fotografías THEN the system SHALL CONTINUE TO consultar cada una de forma independiente, sin enviar identidades previas a los modelos.

3.4 WHEN dos modelos proponen exactamente dos candidatos contradictorios sobre la misma foto THEN the system SHALL CONTINUE TO invocar a Gemini Decision con esas dos alternativas, sin opción «ninguna», y a tratar un empate exacto como no utilizable.

3.5 WHEN aparece un posible cambio de placa THEN the system SHALL CONTINUE TO informarlo, no arbitrar entre fotografías de placas distintas y permitir analizar la última foto por separado sin consultas nuevas; y «Identificar otra placa» SHALL CONTINUE TO abrir una sesión independiente.

3.6 WHEN se reserva o liquida una consulta THEN the system SHALL CONTINUE TO usar la reserva atómica por identificación y global, el diario persistente encadenado por hash, la distinción entre intentadas y facturadas y los límites configurados.

3.7 WHEN un modelo devuelve evidencias THEN the system SHALL CONTINUE TO tratarlas como afirmadas por el modelo y no verificadas, agrupadas con su modelo y su fotografía de procedencia, y SHALL CONTINUE TO mostrar siempre que ningún resultado está confirmado documentalmente.

3.8 WHEN se comparan atributos THEN the system SHALL CONTINUE TO aplicar reglas genéricas y configurables (niveles de atributo, clasificación de `familia`, equivalencias no demostradas) sin excepciones por nombre de placa.

3.9 WHEN no hay llamadas reales autorizadas o el diario no es fiable THEN the system SHALL CONTINUE TO bloquear las llamadas reales, y las pruebas automáticas SHALL CONTINUE TO usar solo proveedores simulados.

3.10 WHEN se usa la interfaz THEN the system SHALL CONTINUE TO ofrecer la misma interfaz, sin rediseño, y SHALL CONTINUE TO excluir la búsqueda documental de esta Spec.

## Alcance

**Incluido:** verificación documental y de SDK del control de razonamiento por modelo; instrumentación de las consultas; política ante `MAX_TOKENS`; experimentos controlados con la foto original; mejora genérica del prompt y comprobación de coherencia entre identidad y evidencia.

**Excluido:** búsqueda y verificación documental (Módulo C); rediseño de la interfaz; reglas por placa; cambio de modelos sin evidencia de los experimentos.

## Decisiones de la usuaria (aprobación del 3 de diciembre de 2026)

1. **Fotografías.** Cinco fotos originales en `pruebas-reales/fotos/` (nombres numéricos). `expected_boards.json` contiene las identidades esperadas y se usa solo para evaluar resultados, nunca en prompts, metadatos ni entradas enviadas a Gemini.
2. **Presupuesto de los experimentos.** Máximo USD 10 en total (techo, no meta), sin sublímite propio de intentos: se usa el saldo global restante y los 500 intentos totales autorizados, sin reinicializar el diario. La usuaria autoriza expresamente las llamadas reales de los experimentos E1 a E4 dentro de esos límites (autorización del 3 de diciembre de 2026, que reemplaza a USD 3 y 120 intentos).
3. **Techo de `salida_max`** para el reintento por truncamiento: 4096.
4. Las respuestas históricas no validan un prompt nuevo: sirven para pruebas deterministas de las reglas, no como evidencia de calidad.

## Cierre de E1 (3 de diciembre de 2026)

E1 quedó completado sin nuevas llamadas en el cierre. Los registros `E1-sondeo.jsonl` y `E1-completo.jsonl` suman 149 intentos. El diario `data/real-calls-ledger.jsonl`, leído sin modificarlo, confirma 147 cargos, 2 liberaciones y USD 0.58471685 cargados para E1. El estado global resultante es 187 intentadas, 179 cargadas, 8 liberadas y USD 0.66577805 gastados.

En la ejecución completa (cinco fotos, tres repeticiones), `gemini-3.8-flash` con `thinkingLevel: MEDIUM` obtuvo 15/15 JSON válidos, 13 evaluaciones `si`, 2 `parcial` y ninguna `no`. Se adopta como configuración **provisional, genérica y por modelo**, priorizando exactitud pese a su mayor duración y costo. No constituye una garantía para placas o imágenes nuevas.

E1 no justifica una configuración ganadora para `gemini-3.5-flash-lite`; se conserva el control con `thinkingBudget: 1024`. La señal `identidad_no_respaldada` sigue siendo exclusivamente informativa. E2–E5 quedan diferidos para una sesión posterior y no se autorizan nuevas inferencias por este cierre. Informe estable: `logs/experimentos/E1-informe.md`.