# Diseño técnico: Identificación visual (visual-identification)

*Estado: APROBADO con correcciones incorporadas (2 de diciembre de 2026). Tasks pendientes de aprobación. No se ejecutó ninguna API ni se escribió código. Las verificaciones técnicas se hicieron solo con documentación oficial (§13).*

Referencias: `requirements.md` de esta Spec y Steering `architecture` (módulos A y B).

## 1. Visión general

El flujo va desde la imagen hasta un resultado de identificación con estado, evidencias y contradicciones. La validación local ocurre en el navegador. Las consultas a IA, el presupuesto y la comparación ocurren en el backend.

```mermaid
flowchart TD
  A[Captura o carga] --> B[Validación local: formato, tamaño, resolución, decodificación]
  B -- falla --> R1[imagen_invalida]
  B -- ok --> C[POST /identifications]
  C --> D[BudgetGuard: estimar y reservar de forma atómica]
  D -- sin presupuesto --> RP[Resultado parcial + presupuesto_agotado]
  D -- ok --> E[Consulta paralela: Modelo A y Modelo B, una foto]
  E --> F[Validación de esquema + reintentos acotados]
  F --> G[Comparador sobre todas las observaciones acumuladas]
  G -- ambos válidos: sin placa --> R2[sin_placa]
  G -- presencia dudosa --> R3[presencia_indeterminada]
  G -- sin candidato razonable --> H[Solicitar evidencia adicional]
  G -- sin conflicto de identidad --> S1[candidata_consistente o provisional]
  G -- conflicto de identidad con candidatos --> I[BudgetGuard + Gemini Decision vía adaptador]
  I --> S2[provisional si elige candidato; ambigua si no hay respuesta utilizable]
  S2 -- ambigua --> H
  R3 --> H
  H --> K[Nueva foto: análisis independiente]
  K --> D
```

## 2. Decisiones de diseño

D1 a D4 están aprobadas, D6 está aprobada como principio y D5 se ajustó según tu indicación. D7 recoge tu confirmación del SDK. Ninguna está validada con pruebas reales.

| # | Decisión | Elección | Alternativa descartada | Motivo |
|---|---|---|---|---|
| D1 | Lenguaje y framework de backend | Node.js con TypeScript | Python (FastAPI) | Comparte esquemas y tipos con el frontend |
| D2 | Validación de esquemas | Zod, con esquemas compartidos entre frontend y backend, y generación de JSON Schema para Structured Outputs | JSON Schema escrito a mano | Una sola fuente de verdad para el contrato |
| D3 | Persistencia de la sesión | En memoria del servidor, con vencimiento configurable. Las imágenes no se guardan en disco | Almacenamiento persistente | El catálogo pertenece al Módulo G. Un reinicio del servidor pierde la sesión |
| D4 | Internacionalización | i18next con diccionarios `es` y `en` | Diccionario propio | Selector de idioma y nuevos idiomas por archivo |
| D5 | Fotografías adicionales (**ajustada**) | Cada foto nueva se analiza de forma independiente, sin identidades previas. El comparador integra las observaciones acumuladas con su procedencia. Las imágenes anteriores se reenvían solo a Gemini Decision cuando hacen falta (§7) | Resumen de evidencias previas como contexto | Evita el sesgo de anclaje. Cuesta dos consultas por foto nueva |
| D6 | Estado tras Gemini Decision (**aprobada como principio**) | El arbitraje produce como máximo `provisional`, sin verificación posterior circular (§8.5) | Permitir `candidata_consistente` | Un árbitro único no equivale a una coincidencia independiente |
| D7 | Cliente de IA | SDK oficial `@google/genai` (3.2.0 o posterior) con `apiVersion: "v1beta"` explícito, para los modelos principales y para `decisions.create`. Sin Python ni cliente REST propio, salvo una limitación real demostrada | Cliente REST propio | Indicado por la usuaria y respaldado por la guía oficial (§8.2) |

## 3. Componentes

### 3.1. Frontend (React + TypeScript)

| Componente | Responsabilidad | Requisitos |
|---|---|---|
| `CaptureView` | Cámara con `getUserMedia` y `facingMode: { ideal: "environment" }` (trasera preferida, con selector para cambiar); carga de archivo como alternativa; mensajes por permiso denegado o contexto no seguro | 1.1 a 1.3, 1.7 |
| `LocalImageValidator` | Función pura y determinista: tipo MIME y firma del archivo, tamaño, resolución mínima, decodificación (`createImageBitmap`). Devuelve `ok` o un código de error | 1.4, 1.5, 2.1 |
| `SessionImages` | Gestiona fotos adicionales de la misma identificación | 1.8, 5.6 |
| `ResultView` | Muestra estado, identidad candidata con atributos `null` como «sin determinar», evidencias, dudas y contradicciones con su procedencia, y la etiqueta «no confirmado documentalmente» en todos los estados | 6.1 a 6.3 |
| `LanguageSelector` | Cambia entre `es` y `en`, persistido en `localStorage`. El idioma se envía al backend en cada solicitud | 6.6, 3.14 |

El navegador no posee claves. Solo conoce la URL del backend.

### 3.2. Backend

| Componente | Responsabilidad | Requisitos |
|---|---|---|
| `IdentificationApi` | Endpoints, validación de entrada, revalidación de formato y tamaño (el servidor no confía en el cliente), idempotencia y límites (§9.7) | 1.4, 2.1, 7.8 |
| `Orchestrator` | Ejecuta el flujo de §1 como máquina de estados explícita | 3, 4, 5 |
| `ModelProvider` (puerto) | `identify(imagen, idioma) → ProviderResult`. Implementaciones: `GeminiProvider` (SDK oficial, D7) y `MockProvider` | 3.13, 8.1, 8.3 |
| `ResponseValidator` | Valida el JSON contra el esquema y rechaza JSON codificado como cadena | 3.6, 3.9, 3.10 |
| `Comparator` | Función pura: integra todas las observaciones acumuladas (por imagen y modelo), calcula todos los hallazgos y después asigna el estado (§6) | 4 |
| `DecisionPort` (puerto) | `decide(DecisionRequest) → DecisionResult` normalizado. Implementaciones: `GeminiDecisionAdapter` (SDK oficial) y `MockDecision` | 5.1 a 5.4 |
| `BudgetGuard` | Estima, reserva de forma atómica y liquida el costo de toda inferencia, incluidos reintentos y Decision, contra el presupuesto por identificación y el global (§9.3, §9.4) | 7.3, 7.4, 7.7 |
| `CostLedger` | Registra por consulta modelo, duración, tokens, costo estimado, costo calculado con `usage` y costo informado | 7.1, 7.2 |
| `SessionStore` | Estado en memoria de la identificación (D3), con límites de sesiones, memoria y vencimiento (§9.7) | 5.6, 5.8, 7.8 |
| `ConfigService` | Modelos, límites, tarifas con vigencia, reglas genéricas de comparación y política de pruebas reales, todo versionado | 3.13, 8.2 |

Las claves se leen solo de variables de entorno del servidor y no se registran ni se devuelven al cliente (Requisitos 3.2 y 7.6).

## 4. API

| Método y ruta | Función |
|---|---|
| `POST /identifications` | Crea la sesión con la primera imagen y ejecuta la identificación |
| `POST /identifications/{id}/images` | Agrega una foto adicional y ejecuta una nueva ronda |
| `GET /identifications/{id}` | Devuelve el resultado vigente |

Las solicitudes `POST` aceptan la cabecera `Idempotency-Key` y el idioma (`es` o `en`).

Respuesta (`IdentificationResult`, con `schema_version`):

```ts
type EstadoIdentificacion =
  | "imagen_invalida" | "sin_placa" | "presencia_indeterminada" | "placa_desconocida"
  | "ambigua" | "provisional" | "candidata_consistente";

interface IdentificationResult {
  schema_version: string;
  id: string;
  ronda: number;
  estado: EstadoIdentificacion;
  motivo_parcial?: "presupuesto_agotado" | "proveedor_fallido" | "tiempo_agotado";
  identidad: Identidad | null;            // null si no hay candidato razonable
  candidatos: Candidato[];
  candidatos_descartados: { candidato: Candidato; motivo: string }[];
  observaciones: ObservacionRegistrada[]; // procedencia por imagen, modelo y ronda (§6)
  evidencias: EvidenciaAfirmada[];        // siempre "afirmada_por_modelo", no verificada
  datos_pendientes: string[];             // p. ej. "sku", "revision_hardware"
  hallazgos: Hallazgo[];                  // posibles equivalencias y advertencias (§6.2, §6.4)
  contradicciones: Contradiccion[];
  accesorios: { nombre: string; procedencias: { modelo: string; imagen_id: string }[] }[]; // no son componentes de la placa
  posible_cambio_de_placa: boolean;       // Contradicción de identidad entre fotografías (§7)
  arbitraje: { seleccion: string } | null; // id de uno de los dos candidatos en conflicto
  advertencias_imagen: string[];
  evidencia_solicitada?: { zona_o_rasgo: string; motivo: string };
  consultas: RegistroConsulta[];
}
```

## 5. Contrato JSON de los modelos principales

Se envía el mismo esquema a ambos modelos (`gemini-3.5-flash-lite` y `gemini-3.8-flash`, configurables). No hay campos de confianza. Todos los atributos admiten `null`, salvo las listas, que pueden estar vacías.

```ts
type AtributoContrato =
  | "fabricante" | "familia" | "modelo_comercial" | "variante_fisica"
  | "sku" | "revision_hardware" | "presencia_de_placa" | "accesorios_visibles"
  | "componentes";

interface ObservacionModelo {
  schema_version: string;
  presencia_de_placa: boolean | null;
  fabricante: string | null;
  familia: string | null;
  modelo_comercial: string | null;
  variante_fisica: string | null;
  sku: string | null;
  revision_hardware: string | null;
  accesorios_visibles: string[];
  evidencia_visual: { rasgo: string; ubicacion: string | null }[];
  datos_dudosos: { atributo: AtributoContrato | null; descripcion: string }[];
  componentes_dudosos: string[];
  contradicciones: { atributo: AtributoContrato | null; descripcion: string }[];
}
```

`datos_dudosos` y `contradicciones` incluyen el atributo afectado (o `null`), para que el comparador sepa si una duda toca la identidad sin interpretar texto libre.

Reglas de contrato:

- Se solicita un objeto JSON directo mediante Structured Outputs cuando la API lo admita para cada modelo (verificación pendiente T0-b, §13). Sin narración ni Markdown.
- Límites configurables de longitud por cadena, de elementos por lista y de `maxOutputTokens`. Una respuesta truncada o que no valida se descarta y cuenta como reintento.
- Una cadena que contenga un objeto JSON dentro de un campo se rechaza (Requisito 3.6).
- **Idioma.** El prompt incluye el idioma elegido en la interfaz. Solo los textos libres (`rasgo`, `ubicacion`, `descripcion`, `componentes_dudosos`) se redactan en ese idioma, en la misma consulta y sin inferencia adicional de traducción. Los valores de atributos (fabricante, modelo, SKU, revisión), los identificadores técnicos y los códigos se transcriben tal como figuran, sin traducir. Los nombres de campos y enumeraciones del contrato no cambian con el idioma (Requisito 3.14).
- Cada consulta analiza **una sola fotografía nueva**, sin identidades propuestas previamente (§7).
- `evidencia_visual` es afirmación del modelo. Ningún dato queda verificado por haberlo devuelto una IA, ni por coincidir dos modelos. El resultado conserva `origen: "afirmada_por_modelo"` y la verificación corresponde al Módulo C.
- **Prompt en dos tareas (Requisito 3.15).** *Transcripción literal*: solo lo impreso, serigrafiado o grabado, sin traducir, y sin inventar ni completar SKU, revisiones o códigos (`null` si no es visible). *Inferencia de identidad*: se permite proponer un `modelo_comercial` razonable por evidencia visual (disposición, conectores, marcas de chips, forma) aunque su nombre no figure en la placa; en ese caso la evidencia lleva el prefijo «Inferred:» y se agrega un `datos_dudosos` sobre `modelo_comercial` con su fundamento. Si la evidencia no alcanza, `modelo_comercial` es `null`. `familia` se pide como clasificación, sin copiar el nombre del modelo.
- **Accesorios.** Disipadores, ventiladores, carcasas y cables se declaran solo en `accesorios_visibles` (Requisito 3.16); el comparador los agrupa en `accesorios` y no los mezcla con evidencia ni componentes de la placa.
- **Evidencias agrupadas.** `evidencias` agrupa por (rasgo, ubicación) normalizados y conserva `procedencias: { modelo, imagen_id }[]`; la interfaz muestra «modelo, foto N» (Requisito 6.8).
- **Límites de salida.** Con las pruebas reales se observó `finishReason: MAX_TOKENS` con `salida_max` 1024. Valores validados: `salida_max` 2048 y `razonamiento_max` 1024.

## 6. Comparación de observaciones

El `Comparator` es una función pura y determinista, con reglas genéricas y configurables. No existe catálogo por placa (Requisito 4.12). Su entrada es el conjunto acumulado de observaciones de la sesión, no solo las de la última ronda:

```ts
interface ObservacionRegistrada {
  imagen_id: string; modelo: string; ronda: number;
  observacion: ObservacionModelo;
}
```

### 6.1. Niveles de atributo (configurables)

| Nivel | Atributos | Efecto de un conflicto |
|---|---|---|
| Identidad | `fabricante`, `familia`, `modelo_comercial`, `variante_fisica` | Discrepancia relevante: `ambigua` |
| Refinamiento | `sku`, `revision_hardware` | Contradicción relevante: `provisional`, nunca `candidata_consistente` |
| Presencia | `presencia_de_placa` | Ver §6.4 |

La clasificación de `variante_fisica` como identidad es conservadora y se calibra con muestras reales (§15).

**Atributos de clasificación (Requisito 4.14).** `comparacion.atributos_clasificacion` (por defecto `["familia"]`) lista los atributos de identidad que describen nomenclatura o clasificación (línea de producto, serie), no la identidad en sí. Una diferencia en ellos produce el hallazgo `diferencia_de_clasificacion` (valores `distinto`) o `equivalencia_no_demostrada` (`posible_equivalencia`). No es Contradicción, no impide `candidata_consistente`, no interviene en la compatibilidad de candidatos ni dispara Decision. Motivo: en las pruebas reales, `familia «Dev Board»` frente a `familia «Coral»` producía `ambigua` sin que hubiera dos placas distintas. Se descartó un catálogo por fabricante; la regla es de configuración, no de nombres de placa.

### 6.2. Comparación de dos valores

Cada par de valores no nulos del mismo atributo recibe uno de tres resultados:

| Resultado | Criterio | Tratamiento |
|---|---|---|
| `igual` | Iguales tras normalización superficial: Unicode NFKC, minúsculas, sin diacríticos, espacios y separadores (`-`, `_`, `/`, espacio) colapsados | Sin hallazgo |
| `posible_equivalencia` | Distintos tras normalizar, pero la diferencia podría ser un alias: mismos tokens en otro orden, o los tokens de un valor son un subconjunto estricto de los del otro | Hallazgo `equivalencia_no_demostrada` |
| `distinto` | Cualquier otra diferencia | Contradicción |

Reglas de preservación: la normalización **no** elimina ni reordena números, letras sueltas, sufijos ni términos de variante (por ejemplo cifras, `+`, `Pro`, `Mini`, `B`). No se descarta ninguna palabra por considerarla ruido. No hay lista de alias por placa. Se eliminó la regla anterior que daba por equivalentes dos nombres cuando uno contenía todos los tokens del otro.

Una `posible_equivalencia` no es equivalencia confirmada ni Contradicción. Se conserva como hallazgo con los dos valores y los tokens que difieren. Su efecto:

- En un atributo de identidad, impide `candidata_consistente`. El estado es `provisional`, con ambos valores listados como candidatos relacionados, y se solicita evidencia que resuelva cuál es el correcto. No dispara Gemini Decision porque no hay un conflicto demostrado.
- En un atributo de refinamiento, el valor se lista como pendiente.

Un valor nulo frente a uno conocido es un complemento, no una Contradicción (Requisito 4.10). El valor conocido se conserva como afirmación de un solo modelo.

### 6.3. Hallazgos y Contradicciones

El comparador primero **calcula todos los hallazgos** y recién después asigna el estado. Cada hallazgo conserva su procedencia:

```ts
interface Contradiccion {
  id: string;
  atributo: AtributoContrato;
  tipo: "entre_modelos" | "entre_imagenes" | "declarada_por_modelo" | "con_evidencia_verificable";
  valores: { valor: string; modelo: string; imagen_id: string; ronda: number }[];
  nivel: "identidad" | "refinamiento" | "presencia" | "otro";
  estado: "pendiente" | "arbitrada";   // "arbitrada" no equivale a resuelta
}
```

- `entre_modelos`: modelos distintos sobre la misma imagen.
- `entre_imagenes`: observaciones sobre imágenes distintas. Cubre las fotos adicionales que contradicen una identificación anterior. Una Contradicción de identidad de este tipo activa `posible_cambio_de_placa` (§7): puede tratarse de otra placa, no de un desacuerdo entre modelos.
- `declarada_por_modelo`: la lista `contradicciones` de una observación.
- `con_evidencia_verificable`: existe en el modelo de datos, pero esta Spec nunca la genera. Corresponde a la verificación documental posterior (Requisito 4.13).

### 6.4. Asignación de estado

Se evalúa una vez calculados todos los hallazgos, en este orden:

1. **Presencia.** Se evalúa por imagen, con las observaciones válidas de ambos modelos.
   - Todas las imágenes tienen ambos modelos válidos con `presencia_de_placa == false`: `sin_placa`.
   - Alguna imagen tiene `true` y ningún `false` en las observaciones de esa imagen: presencia establecida.
   - Cualquier otro caso (algún `null`, un modelo `true` y otro `false`, un solo modelo válido que informa `false`): `presencia_indeterminada`. Se registra la Contradicción si existe, no se asigna identidad y se solicita otra foto (Requisito 2.3).
   - Un proveedor fallido no cuenta como `false` ni como `true`. Se registra como `motivo_parcial: "proveedor_fallido"`.
2. **Candidato razonable.** Con presencia establecida, existe candidato si al menos una observación aporta `modelo_comercial` no nulo (mínimo configurable). Sin candidato, se solicita evidencia adicional, y al agotarse las rondas el estado es `placa_desconocida`. Nunca se asigna `provisional` sin candidato (Requisito 3.11).
3. **Con candidato**, según los hallazgos:
   1. Algún `distinto` en un atributo de identidad: `ambigua`. Los candidatos son los valores en conflicto.
   2. Si no, cualquiera de estas condiciones da `provisional`: `distinto` en refinamiento; `posible_equivalencia` en identidad; `contradicciones` declaradas sobre atributos de identidad o refinamiento; `datos_dudosos` sobre un atributo de identidad; `modelo_comercial` aportado por un solo modelo; un proveedor fallido.
   3. Si no, ambos modelos coinciden (`igual`) en `modelo_comercial` y no queda ningún hallazgo relevante pendiente: `candidata_consistente`. Si `sku` y `revision_hardware` son nulos, se listan como pendientes sin impedir este estado (Requisito 4.6).

Como el paso 3 se aplica después de recopilar todos los hallazgos, una coincidencia en `modelo_comercial` no oculta un conflicto de `sku`, `revision_hardware`, `variante_fisica` u otro atributo: el conflicto queda registrado y el estado lo refleja.

Una discrepancia que no cae en 3.1 ni en 3.2 (por ejemplo, una diferencia en `accesorios_visibles`) se informa como advertencia. No dispara Gemini Decision ni cambia el estado.

El resultado no depende del orden en que se entregan los modelos ni las imágenes (pruebas de propiedades, §12).

## 7. Fotografías adicionales

- Cada fotografía nueva se analiza de forma independiente, con el mismo prompt y contrato que la primera. No incluye identidades ni resúmenes previos, por lo que los modelos no quedan condicionados por errores anteriores.
- Cada resultado se guarda como `ObservacionRegistrada`, con imagen, modelo y ronda. El comparador recalcula el estado sobre todas las observaciones acumuladas (§6).
- Las imágenes anteriores no se reenvían a los modelos principales. Se reenvían únicamente a Gemini Decision, y solo las imágenes cuyas observaciones intervienen en la discrepancia que se arbitra (§8).
- Una fotografía repetida (mismo hash dentro de la sesión) se rechaza sin consultar modelos.
- El máximo de rondas es configurable. Al alcanzarlo, el estado es `ambigua` si hay candidatos, `placa_desconocida` si hay presencia y ningún candidato, o `presencia_indeterminada` si la presencia nunca se estableció (Requisitos 5.7 y 5.9).
- Costo: cada foto nueva cuesta dos consultas a los modelos principales. No se reduce con contexto previo, a cambio de eliminar el sesgo de anclaje.
- **Sesiones independientes.** «Identificar otra placa» descarta el identificador de sesión del cliente y la siguiente foto crea una sesión nueva (`POST /api/identifications`), sin observaciones previas. «Agregar foto de esta misma placa» usa `POST /api/identifications/:id/images`.
- **Posible cambio de placa.** Si hay una Contradicción de identidad `entre_imagenes`, el resultado marca `posible_cambio_de_placa: true`, el estado es `ambigua`, no hay arbitraje (no se arbitra entre fotos de placas distintas), no se elige ni descarta ninguna identidad y `evidencia_solicitada` es `null`. La interfaz informa el conflicto y ofrece «Analizar la última foto por separado».
- **Separación sin consultas.** `POST /api/identifications/:id/separar` (solo aplica con `posible_cambio_de_placa`; 409 `separacion_no_aplicable` en otro caso) mueve la última fotografía, con sus observaciones, fallos y registros de consulta ya obtenidos, a una sesión nueva (ronda 1), y recalcula ambas con el comparador. Devuelve `{ nueva, anterior }`. No realiza ninguna consulta a modelos. La interfaz permite alternar con «Ver la otra identificación».
- Al alcanzar `rondas_maximas`, `evidencia_solicitada` es `null`: no se piden más fotografías (Requisito 5.5).

## 8. Gemini Decision

### 8.1. Condiciones de invocación

Se invoca solo si se cumplen todas estas condiciones (conflicto arbitrable, Requisito 5.1): el estado es `ambigua` por §6.4 (paso 3.1); hay al menos una Contradicción de identidad `entre_modelos` y ninguna de identidad `entre_imagenes`; existen **exactamente dos** candidatos; ambos fueron propuestos sobre una misma fotografía; y `BudgetGuard` reserva el costo. Las imágenes enviadas son solo aquellas en las que ambos candidatos aparecen. En cualquier otro caso (un candidato frente a un modelo que no identifica, tres o más candidatos, identidades de fotografías distintas) no se invoca y, si corresponde, se solicita evidencia adicional (Requisito 5.5).

### 8.2. Contrato nativo verificado

Fuentes: la [guía oficial de la Decisions API](https://aistudio.google.com/docs/decisions-api) y el [codelab oficial](https://codelabs.developers.google.com/getting-started-with-gemini-decisions-api), leídos el 2 de diciembre de 2026. La versión del SDK (`@google/genai` 3.2.0 o posterior) la confirmó la usuaria en el [changelog oficial](https://github.com/googleapis/js-genai/blob/main/CHANGELOG.md); no se volvió a verificar.

Hechos verificados:

- Cliente TypeScript: `new GoogleGenAI({ apiVersion: "v1beta" })` y `ai.decisions.create({ model: "gemini-decision-1", input, questions })`.
- Tipos de pregunta: `noul` (sí/no), `choice` (2 a 255 opciones) y `score`. La respuesta es una unión discriminada por `type`. En `choice` devuelve `choice`, `probabilities` y `confidence`.
- `input` acepta bloques multimodales, con `resolution` configurable en imágenes. Varias preguntas pueden evaluarse sobre una misma entrada.
- El uso se informa en `usage`: `total_input_tokens`, `input_tokens_by_modality` y `total_output_tokens` (siempre 0).
- Una pregunta `choice` siempre reparte probabilidad entre las opciones, aunque ninguna encaje. La guía recomienda una opción comodín con descripción explícita.
- Las claves de opciones se ordenan alfabéticamente (bytes UTF-8) antes de evaluar. Un empate exacto lo gana la primera clave alfabética.

Verificado en los tipos del paquete instalado (T0-a, §13): bloques de imagen en línea `{ type: "image", data, mime_type, resolution }`.

### 8.3. Diseño de la pregunta

Se usa **una sola pregunta `choice`** por arbitraje, sin preguntas adicionales:

- Exactamente dos opciones, `c1` y `c2`, asignadas en un orden determinista por id de candidato (no por el orden de llegada de los modelos). **No existe la opción «ninguna de las anteriores»** (Requisito 5.2): las pruebas reales mostraron que, con comodín y tres candidatos de placas distintas, Decision elegía «ninguna» o `c1` sin criterio. `construirPreguntaDecision` falla si no recibe exactamente dos candidatos.
- Empate exacto: la API desempata por clave alfabética, lo que favorecería a `c1` de forma arbitraria. Si `probabilities[c1] === probabilities[c2]`, el adaptador devuelve `utilizable: false` con `motivo: empate_exacto`. Esta regla no es un umbral de confianza.
- `criteria`: una descripción breve por candidato, construida solo con los atributos propuestos (fabricante, familia, modelo comercial, variante).
- `input`: un bloque de texto con la instrucción y las imágenes relevantes, con `resolution` configurable (por defecto `low`).
- Gemini Decision no recibe ni debe producir explicaciones ni evidencias de texto libre.

### 8.4. Contrato interno y adaptador

```ts
interface DecisionRequest {
  imagenes: ImagenRef[];
  candidatos: { id: string; atributos: Candidato }[];  // exactamente dos
}
interface DecisionResult {          // modelo interno normalizado
  seleccion: string;                // id de uno de los dos candidatos
  uso: { tokens_entrada: number; tokens_salida: number; por_modalidad: { modalidad: string; tokens: number }[] };
}
```

`GeminiDecisionAdapter` traduce entre este contrato y el formato nativo. Descarta `probabilities` y `confidence` al normalizar: no forman parte del resultado ni intervienen en la aceptación (Requisito 5.3). Pueden quedar en un log de diagnóstico, sin efecto sobre el estado. Una respuesta sin un `choice` válido, o con una clave desconocida, es una respuesta no utilizable.

### 8.5. Efecto del arbitraje

| Resultado | Estado | Qué se conserva |
|---|---|---|
| Selecciona un candidato | `provisional` con ese candidato, todavía no verificado | Observaciones originales, selección, Contradicciones con `estado: "arbitrada"` (no resueltas) y candidatos descartados con el motivo «no seleccionado en arbitraje» |
| Empate exacto, respuesta no utilizable o fallo | `ambigua` con `motivo_parcial`; se aplican los reintentos de §9.5 | Todo lo anterior |

La discrepancia original entre modelos no impide seleccionar un candidato, porque es la razón del arbitraje. No se agrega una verificación posterior contra las mismas observaciones, porque sería circular. Las Contradicciones `entre_modelos` o `entre_imagenes` se distinguen de las `con_evidencia_verificable`, que no existen en esta etapa (§6.3). Con arbitraje, el estado máximo es `provisional` (D6).

Limitación conocida: una pregunta `choice` siempre elige una opción, y la selección se acepta sin umbral de probabilidad. El comodín y la regla de empate reducen el riesgo, pero una selección débil puede aparecer como `provisional`. Por eso nunca se muestra como confirmada. Si las muestras reales revelan un problema, se evaluará un criterio adicional (§15).

## 9. Control de costos y de recursos

### 9.1. Tarifas (configuración con fecha de vigencia)

Leídas de la [página oficial de precios](https://aistudio.google.com/docs/pricing) el 2 de diciembre de 2026. USD por millón de tokens, nivel de pago.

| Modelo | Entrada | Salida (incluye razonamiento) |
|---|---|---|
| `gemini-3.5-flash-lite` | 0,30 | 2,50 |
| `gemini-3.8-flash` | 0,75 hasta el 31/12/2026; 1,50 desde el 1/1/2027 | 3,75 hasta el 31/12/2026; 7,50 desde el 1/1/2027 |
| `gemini-decision-1` | 0,10 | No se factura (0 tokens de salida) |

Como la tarifa de `gemini-3.8-flash` cambia el 1 de enero de 2027, la configuración guarda tarifas con fecha de vigencia y el estimador usa la tarifa del día de la consulta. La fuente de verdad es el archivo de configuración; esta tabla es el valor inicial. Según la misma página, el nivel gratuito permite usar los datos para mejorar los productos de Google y el de pago no. Por eso conviene que las pruebas con fotografías reales usen una cuenta de pago (decisión de la usuaria, §15).

### 9.2. Estimación conservadora

`costo_estimado = tokens_entrada_max × tarifa_entrada + tokens_salida_max × tarifa_salida`, con la tarifa vigente.

- `tokens_entrada_max`: cota superior configurable por imagen, más el prompt y el esquema. La cota inicial se fija con prudencia y se ajusta con los `usage` reales de las pruebas autorizadas. El codelab muestra, para una sola imagen de ejemplo, 266 tokens con `resolution: "low"` y 1064 con `"high"`. Es un único ejemplo y no se adopta como valor.
- `tokens_salida_max`: `maxOutputTokens` más el máximo de razonamiento configurado. Las pruebas reales confirmaron (T0-b) que `maxOutputTokens` **incluye** los tokens de razonamiento: con `salida_max` 1024, `gemini-3.5-flash-lite` terminó con `finishReason: MAX_TOKENS` y JSON truncado. La suma de ambos límites sobrestima el máximo posible (doble conteo): se mantiene a propósito como cota conservadora. Valores vigentes: `salida_max` 2048 y `razonamiento_max` 1024.
- Gemini Decision: solo entrada, a la tarifa de `gemini-decision-1`. Las instrucciones y criterios de la pregunta también suman tokens, y se incluyen en la cota.

### 9.3. Reserva atómica

`BudgetGuard.reservar(sesion, estimado)` comprueba y descuenta, en una sola operación síncrona, el presupuesto de la identificación **y** el presupuesto global de pruebas reales (`RealCallsPolicy`). Entre la comprobación y el descuento no hay ningún `await`, de modo que dos solicitudes concurrentes no pueden reservar el mismo saldo. Si alguno de los dos presupuestos no alcanza, la reserva se rechaza y la consulta no se ejecuta (`presupuesto_agotado`).

Alcance: la atomicidad vale dentro de un único proceso del backend (D3). Con varias instancias haría falta un almacén compartido, lo que queda fuera de esta Spec.

Se aplica a toda inferencia: las dos consultas paralelas (se reservan juntas, todo o nada), cada reintento y Gemini Decision.

### 9.4. Liquidación

| Desenlace | Tratamiento de la reserva |
|---|---|
| Éxito con `usage` | Se libera la reserva y se carga el costo calculado con los tokens informados |
| Éxito sin `usage` | Se conserva el costo estimado |
| Respuesta recibida pero no válida (esquema) | Se carga según `usage` si existe, o el estimado. Los tokens se facturan igualmente |
| Tiempo agotado, cancelación o error 5xx | Se conserva el costo estimado completo. No se asume gratuita |
| Rechazo confirmado antes de procesar (error de argumentos, autenticación o cuota, sin `usage`) | Se libera la reserva |

`costo_informado` solo se completa si la respuesta del proveedor trae un costo explícito. El costo calculado con los tokens de `usage` y la tarifa configurada se registra como `costo_calculado_con_usage`, separado de `costo_estimado`. La latencia nunca se usa para inferir costo.

### 9.5. Reintentos

Máximo finito configurable por modelo y por identificación, con espera creciente. Cada reintento reserva de nuevo mediante `BudgetGuard`. Aplican a errores transitorios y a respuestas que no validan. No se reintentan los errores de autenticación ni de cuota.

### 9.6. Fallos parciales

Si un modelo falla, se continúa con el otro, se registra `proveedor_fallido` y la presencia se evalúa según §6.4. Se asigna `provisional` solo con candidato razonable (Requisito 3.11). Si ambos fallan, se informa el error con opción de reintentar (Requisito 3.12).

### 9.7. Límites de recursos y duplicados

| Control | Comportamiento |
|---|---|
| Solicitudes duplicadas | Cabecera `Idempotency-Key`: una repetición mientras la primera está en curso comparte su resultado, y después devuelve el resultado guardado. La misma imagen (hash SHA-256) dentro de una sesión se rechaza como duplicada, sin consulta |
| Una ronda a la vez | Una segunda solicitud sobre una sesión con una ronda en curso recibe 409 |
| Sesiones simultáneas | Máximo configurable. Si se supera, 429 |
| Memoria | Máximo de imágenes por sesión, bytes por imagen y bytes totales en memoria. El tamaño del cuerpo se limita antes de leerlo completo |
| Vencimiento | Las sesiones y sus imágenes vencen tras un tiempo configurable y se eliminan de memoria. Las imágenes no se escriben en disco |
| Presupuesto | Reserva atómica según §9.3 |

### 9.8. Política de pruebas reales

```ts
interface RealCallsPolicy {
  enabled: boolean;            // false por defecto
  approval_id: string | null;  // referencia a la autorización de la usuaria
  max_budget_usd: number;      // límite global del conjunto de pruebas reales
  max_calls: number;
  spent_estimated_usd: number; // acumulado de reservas y cargos (§9.4)
}
```

**Solicitudes intentadas y facturadas (Requisito 7.10).** El diario (`EstadoLedger`) informa `intentadas` (toda reserva escrita, incluidas las rechazadas antes de procesarse) y `facturadas` (reservas menos liberaciones). `max_calls` se aplica sobre `facturadas`. Cada `RegistroConsulta` lleva `facturada` y `finish_reason`; el evento `inferencia_fin` del registro agrega `motivo_invalido` y `detalle_invalido` (mensaje del analizador de JSON), y el diagnóstico legible los muestra, con la explicación de `MAX_TOKENS` cuando corresponde.

Con `enabled: false` solo se usan `MockProvider` y `MockDecision`. Con la política habilitada, las llamadas dentro de `max_budget_usd` y `max_calls` no requieren autorización por inferencia. Al agotarse cualquiera de los dos límites, no se realiza ninguna llamada real. Este límite global se suma al límite por identificación. Solo la usuaria modifica la política, en la configuración del servidor.

### 9.9. Registro

```ts
interface RegistroConsulta {
  modelo: string; tipo: "identificacion" | "decision";
  imagen_ids: string[]; ronda: number; reintento: number;
  inicio: string; duracion_ms: number;
  tokens_entrada: number | null; tokens_salida: number | null;
  tokens_por_modalidad: { modalidad: string; tokens: number }[] | null;
  costo_estimado: number;
  costo_calculado_con_usage: number | null;
  costo_informado: number | null;
  resultado: "ok" | "esquema_invalido" | "error" | "tiempo_agotado" | "cancelada" | "omitida_por_presupuesto";
}
```

## 10. Manejo de errores

| Situación | Resultado |
|---|---|
| Archivo no cumple formato, tamaño, resolución o decodificación | `imagen_invalida` en el cliente. El servidor revalida y responde 400 con el código |
| Ambos modelos válidos informan sin placa | `sin_placa` |
| Presencia `null`, en conflicto, o un solo modelo válido | `presencia_indeterminada`, sin identidad, y solicitud de otra foto |
| Respuesta no valida el esquema | Descarte, registro del motivo y reintento acotado |
| Un modelo falla definitivamente | Continúa con el otro y registra `proveedor_fallido`. `provisional` solo con candidato razonable |
| Ambos fallan | Error con opción de reintentar |
| Sin presupuesto | Resultado parcial con `presupuesto_agotado` |
| Solicitud duplicada, ronda en curso o límite de sesiones | Resultado compartido, 409 o 429 (§9.7) |
| Cámara no disponible o permiso denegado | Mensaje y carga de archivo disponible |

## 11. Presentación e idioma

- Todos los estados se acompañan del aviso «Identificación no confirmada documentalmente», incluido `candidata_consistente` (Requisito 6.2). El color no es el único indicador de estado.
- La interfaz está en `es` y `en`, con selector. Los textos libres de los modelos llegan ya en el idioma elegido (§5). Si la persona cambia de idioma después de una ronda, los textos de esa ronda se muestran en el idioma original, rotulados así, sin traducción adicional.
- Los nombres oficiales, identificadores técnicos y códigos se muestran sin traducir.
- Los controles son accesibles por teclado y tienen etiquetas para lectores de pantalla (Requisito 6.7).
- Los atributos `null` se muestran como «sin determinar».

## 12. Estrategia de pruebas

Las pruebas deterministas usan `MockProvider` y `MockDecision` con fixtures. Ninguna llamada real se ejecuta sin la política de §9.8.

| Caso | Nivel | Verifica |
|---|---|---|
| Coincidencia de modelos | Comparador | `candidata_consistente` |
| Discrepancia de identidad | Orquestador | `ambigua` e invocación de Decision |
| Dato desconocido en un modelo y conocido en otro | Comparador | No es Contradicción |
| Diferencia superficial (mayúsculas, diacríticos, separadores) | Comparador | `igual`, sin hallazgo |
| **Falsa equivalencia de nombres** (un nombre contiene los tokens del otro, p. ej. `X` frente a `X Pro`) | Comparador | `posible_equivalencia`, nunca `igual` ni `candidata_consistente`; no se pierden números ni sufijos |
| **Contradicción entre variantes** (misma familia, `variante_fisica` distinta) | Comparador | Contradicción de identidad y `ambigua` |
| Coincidencia de modelo comercial con `sku` o revisión en conflicto | Comparador | El conflicto queda registrado y el estado es `provisional` |
| Coincidencia incorrecta entre modelos | Orquestador | El resultado nunca se presenta como confirmado |
| Discrepancia irrelevante (`accesorios_visibles`) | Comparador | Advertencia, sin Decision ni cambio de estado |
| **Resolución mediante Decision** (selecciona candidato) | Orquestador con `MockDecision` | `provisional`, Contradicciones `arbitrada`, observaciones originales intactas |
| Respuesta de Decision no utilizable | Orquestador | `ambigua` y solicitud de evidencia |
| Empate exacto en Decision | Adaptador | `empate_exacto`: no utilizable, sin selección |
| Pregunta de Decision | Adaptador | Exactamente dos opciones, sin «ninguna»; falla con otro número de candidatos |
| Un candidato frente a un modelo que no identifica; tres candidatos | Comparador y orquestador | Sin Decision |
| Diferencia de familia (clasificación) | Comparador | Hallazgo `diferencia_de_clasificacion`, sin contradicción ni Decision |
| Sin candidatos razonables | Orquestador | Solicitud de evidencia sin Decision |
| **Foto adicional que contradice la identificación anterior** | Comparador y orquestador | Contradicción `entre_imagenes`; `posible_cambio_de_placa`, `ambigua`, sin Decision |
| Separar la última foto | Orquestador y API | Sesión nueva con respuestas reutilizadas, cero consultas nuevas |
| Respuestas reales registradas (`respuestas-reales.json`) | Comparador y validador | Repetición determinista sin inferencias: Pi 5, Nano ESP32, Coral, mezclas de placas, truncadas por `MAX_TOKENS` |
| «Identificar otra placa» | Interfaz y API | Sesión independiente sin observaciones previas |
| Foto adicional: análisis independiente | Orquestador | El prompt de la ronda no contiene identidades previas |
| Foto duplicada | API | Rechazo sin consulta |
| Ausencia de placa (ambos válidos `false`) | Orquestador | `sin_placa`, sin Decision |
| Presencia desconocida (`null`, conflicto o un solo modelo válido) | Comparador | `presencia_indeterminada`, sin identidad |
| Falla de un proveedor | Orquestador | `proveedor_fallido`; `provisional` solo con candidato razonable |
| Falla de ambos | Orquestador | Error con opción de reintentar |
| JSON inválido o codificado como cadena | `ResponseValidator` | Descarte y reintento acotado |
| Imagen con disipador | Comparador | Zonas desconocidas sin datos inventados |
| Placa desconocida | Orquestador | `placa_desconocida` |
| Modelos casi idénticos | Comparador | Tratamiento según §6.2 y §6.4 |
| Agotamiento del presupuesto | `BudgetGuard` | No se ejecuta la consulta, `presupuesto_agotado` |
| **Solicitudes concurrentes que intentan superar el presupuesto** | `BudgetGuard` | Con N reservas simultáneas, la suma reservada nunca supera el presupuesto por identificación ni el global |
| Consulta fallida o cancelada | `BudgetGuard` | La reserva no se libera, salvo rechazo confirmado previo al procesamiento |
| Reintentos | `BudgetGuard` | Límite finito respetado |
| Solicitudes duplicadas con la misma `Idempotency-Key` | API | Una sola ejecución |
| Límites de sesiones, memoria y vencimiento | API y `SessionStore` | 429 al exceder; imágenes eliminadas al vencer |
| Idioma | Orquestador | El prompt incluye el idioma elegido; atributos y códigos no se traducen |

Además: pruebas de contrato de esquemas (Zod), pruebas de propiedades del comparador (el resultado no depende del orden de modelos ni de imágenes, y es determinista), pruebas de `LocalImageValidator` y pruebas de interfaz para idioma y avisos. Los casos nuevos se registran según el Requisito 8.5.

Las pruebas con el servicio real son un conjunto aparte, deshabilitado por defecto y sujeto a §9.8. Una prueba simulada no valida la integración real.

## 13. Verificaciones técnicas

**Completadas el 2 de diciembre de 2026 con documentación oficial, sin llamadas pagas:**

- Identificadores `gemini-3.5-flash-lite`, `gemini-3.8-flash` y `gemini-decision-1`, y sus tarifas (§9.1).
- Contrato nativo de la Decisions API: solicitud y respuesta, tipos de pregunta, comportamiento de `choice`, orden de claves y `usage` (§8.2).
- Cliente TypeScript con `apiVersion: "v1beta"` (guía oficial). Versión del SDK 3.2.0 o posterior (confirmada por la usuaria).

**Verificadas en los tipos de `@google/genai` 3.6.1 instalado (tarea 1, sin llamadas):**

- T0-a. `ai.decisions.create({ model, input, questions }, opciones)`. Bloque de imagen en línea: `{ type: "image", data: <base64>, mime_type, resolution }` con `resolution` en `low | medium | high | ultra_high`. Respuesta `ChoiceAnswer { type: "choice", choice, confidence, probabilities }` y `usage { total_input_tokens, total_output_tokens, input_tokens_by_modality }`.
- T0-b. `models.generateContent` admite `responseMimeType: "application/json"` con `responseJsonSchema`, `maxOutputTokens` y `thinkingConfig.thinkingBudget`. El uso informa `thoughtsTokenCount` separado de `candidatesTokenCount`; se facturan ambos como salida. Los tipos no aclaran si `maxOutputTokens` incluye el razonamiento: la estimación suma ambos límites.
- Hallazgo: el SDK reintenta por defecto (hasta 5 intentos). Los adaptadores lo desactivan (`httpOptions.retryOptions.attempts: 1` y `retries: { strategy: "none" }`) para que cada intento pase por `BudgetGuard`.

**Pendientes (requieren llamadas reales autorizadas, tarea 12.3):**

- T0-c. Cotas de tokens por imagen: hoy son valores prudentes de configuración; se ajustarán con los `usage` reales.
- Que `thinkingBudget` sea aceptado por los modelos 3.x configurados.
- Disponibilidad de los tres modelos en la cuenta de la usuaria.

## 14. Trazabilidad

| Requisito | Secciones |
|---|---|
| 1 Captura | 3.1 |
| 2 Validación | 3.1, 5, 6.4, 10 |
| 3 Consulta y contrato | 3.2, 5, 9.5, 9.6 |
| 4 Comparación | 6 |
| 5 Candidatos y evidencia | 7, 8 |
| 6 Presentación | 3.1, 4, 11 |
| 7 Costos y recursos | 9 |
| 8 Extensibilidad y pruebas | 3.2, 12 |

## 15. Decisiones aún abiertas

1. Valores de configuración: formatos, tamaño y resolución de imagen, tokens, tiempos, reintentos, rondas, sesiones, memoria, vencimiento y presupuestos.
2. Calibración con muestras reales: regla de `posible_equivalencia` (§6.2), clasificación de `variante_fisica` (§6.1) y comportamiento de Decision con selecciones débiles (§8.5).
3. Cotas de tokens por imagen y fórmula final de la estimación (T0-b y T0-c).
4. Presupuesto y número de llamadas del conjunto acotado de pruebas reales, y confirmación de que se ejecutarán con una cuenta de pago (§9.1).
5. Política de retención de imágenes más allá de la sesión (depende del Módulo G).
