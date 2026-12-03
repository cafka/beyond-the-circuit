# Requirements Document

*Spec de funcionalidad · Flujo Requirements-First · Estado: APROBADO con ajustes (2 de diciembre de 2026); Design aprobado con correcciones; Tasks pendientes de aprobación*

Contexto arquitectónico: `architecture` (Steering de Beyond the Circuit v1.3), módulos A y B. Esta Spec no autoriza la implementación hasta que Tasks sea aprobado.

## Introduction

Esta Spec cubre la entrada de imágenes (Módulo A) y la identificación visual de la placa (Módulo B). El resultado es una identidad candidata de la placa, con su evidencia, sus datos dudosos y su Estado_de_Identificación, ninguno de ellos documentalmente confirmado, lista para ser consumida más adelante por la búsqueda documental.

El sistema debe funcionar con placas de cualquier fabricante, familia o generación. Las diferencias entre placas se expresan mediante datos y configuración, no mediante condiciones sobre nombres de placas concretas.

## Scope

**Incluido:**
- Captura desde la cámara del navegador y carga de imágenes locales.
- Validación local determinista de la imagen y detección de presencia de placa dentro de las consultas de identificación.
- Consulta paralela a dos modelos Gemini con contratos JSON estructurados.
- Comparación de resultados, evaluación de candidatos con Gemini Decision y solicitud de fotografías adicionales.
- Registro de modelo, duración, tokens y costo por consulta.
- Proveedores simulados para pruebas deterministas.

**Excluido (Specs posteriores):**
- Búsqueda y verificación documental (Módulo C), normalización técnica (D), geometría y 3D (E), fichas educativas (F) y catálogo persistente (G).
- Aplicaciones móviles nativas.
- Decisiones de backend, persistencia, hosting y CAD, pendientes de diseño.

## Glossary

- **Sistema**: la aplicación web Beyond the Circuit en su conjunto (frontend y servicios de backend).
- **Servicio_de_Identificación**: componente de backend que orquesta las consultas a los modelos y la comparación.
- **Modelo_Primario_A / Modelo_Primario_B**: los dos modelos consultados en paralelo (según el acuerdo vigente, Gemini 3.5 Lite y Gemini 3.8 Flash). Sus identificadores son configurables.
- **Gemini_Decision**: consulta de arbitraje que evalúa candidatos cuando los modelos primarios discrepan.
- **Identidad_Candidata**: propuesta de fabricante, familia, modelo y variante, junto con su evidencia.
- **Evidencia_Visual**: rasgo observable que un modelo declara haber visto en la imagen (serigrafía, texto, conector, componente).
- **Dato_Dudoso**: atributo o componente que el modelo no puede afirmar con certeza.
- **Contradicción**: par de afirmaciones incompatibles entre modelos o dentro de una misma respuesta.
- **Estado_de_Identificación**: resultado de una identificación, uno de `imagen_invalida`, `sin_placa`, `presencia_indeterminada`, `placa_desconocida`, `ambigua`, `provisional` o `candidata_consistente`. Ninguno equivale a una identidad documentalmente confirmada.
- **Contrato_JSON**: esquema validado de entrada o salida entre módulos y proveedores de IA.
- **Proveedor_Simulado**: implementación determinista de un proveedor de IA usada en pruebas.
- **Presupuesto**: monto máximo de gasto aprobado para una identificación o para un conjunto de pruebas reales.
- **Costo_Estimado**: costo calculado por el Sistema con una estimación conservadora antes de una consulta.
- **Costo_Informado**: costo que el proveedor reporta tras la consulta, cuando lo informa.

## Requirements

### Requisito 1: Captura y carga de imágenes

**Historia de usuario:** Como persona usuaria, quiero fotografiar mi placa con la cámara o subir una imagen guardada, para iniciar la identificación desde un teléfono o una computadora.

#### Criterios de aceptación

1. WHEN la persona usuaria abre la pantalla de entrada, THE Sistema SHALL ofrecer dos opciones: usar la cámara y cargar un archivo de imagen local.
2. WHERE el navegador soporta acceso a la cámara y el origen es HTTPS o localhost, THE Sistema SHALL permitir capturar una fotografía desde la cámara y SHALL priorizar la cámara trasera del dispositivo cuando esté disponible, permitiendo cambiar a otra cámara.
3. IF la cámara no está disponible, el permiso es denegado o el origen no es seguro, THEN THE Sistema SHALL informar la causa en lenguaje claro y mantener disponible la carga de archivos.
4. WHEN la persona usuaria selecciona un archivo o captura una fotografía, THE Sistema SHALL validar localmente, de forma determinista y sin consultar modelos de IA, el formato, el tamaño, la resolución y la decodificación de la imagen, y SHALL rechazar las que no cumplan con un mensaje que indique la causa y los formatos admitidos.
5. IF el tamaño del archivo supera el límite configurado, THEN THE Sistema SHALL rechazarlo e indicar el límite.
6. THE Sistema SHALL ser utilizable en pantallas de teléfono y de computadora.
7. THE Sistema SHALL recomendar una vista cenital con buena iluminación, sin exigir en ningún caso retirar disipadores, coolers, accesorios ni conexiones.
8. WHEN la persona usuaria lo solicita, THE Sistema SHALL permitir agregar fotografías adicionales (otra cara, otro ángulo, detalle de serigrafía) asociadas a la misma identificación.

### Requisito 2: Validación de la imagen

**Historia de usuario:** Como persona usuaria, quiero saber pronto si mi foto sirve, para no esperar un resultado que no podrá ser fiable.

#### Criterios de aceptación

1. THE Sistema SHALL realizar localmente, antes de cualquier consulta a modelos, las validaciones deterministas de formato, tamaño, resolución mínima y decodificación (Requisito 1.4), y SHALL NOT enviar a los modelos una imagen que no las supere. En ese caso el resultado es `imagen_invalida`.
2. WHEN una imagen supera la validación local, THE Servicio_de_Identificación SHALL obtener la presencia de una placa electrónica visible dentro de las mismas consultas de identificación a los dos modelos principales, mediante el campo `presencia_de_placa` del Contrato_JSON, y SHALL NOT realizar una inferencia adicional exclusivamente para validar esa presencia.
3. THE Servicio_de_Identificación SHALL distinguir tres situaciones: (a) ausencia de placa, cuando los dos modelos principales responden con validez y ambos informan `presencia_de_placa` falsa; (b) presencia desconocida, cuando algún valor es `null`, cuando los modelos discrepan o cuando solo respondió un modelo; y (c) fallo de un proveedor, que se registra por separado y no equivale a ausencia ni a presencia. IF se da (a), THEN THE Sistema SHALL asignar `sin_placa`, no invocar a Gemini_Decision ni realizar más consultas, y pedir otra fotografía. IF se da (b), THEN THE Sistema SHALL asignar `presencia_indeterminada`, registrar la discrepancia como Contradicción cuando exista y pedir otra fotografía, sin asignar ninguna identidad.
4. IF la imagen presenta desenfoque, perspectiva extrema, iluminación deficiente u obstrucciones que limitan el análisis, THEN THE Sistema SHALL advertir la limitación específica y sugerir cómo mejorar la fotografía.
5. WHEN una imagen presenta limitaciones no bloqueantes, THE Sistema SHALL permitir continuar con la identificación y conservar las advertencias en el resultado.
6. WHILE una placa tiene disipador, cooler, accesorios o pines soldados que ocultan zonas, THE Sistema SHALL tratarlos como condiciones normales de entrada y registrar las zonas no visibles como datos desconocidos.
7. THE Sistema SHALL distinguir y comunicar por separado cinco resultados: `imagen_invalida` (falla la validación local), `sin_placa` (ambos modelos informan que no hay placa visible), `presencia_indeterminada` (no puede establecerse si hay placa), `placa_desconocida` (hay placa pero no existe candidato razonable) y `ambigua` (hay candidatos y discrepancias relevantes sin resolver).

### Requisito 3: Consulta paralela a modelos de IA con contrato estructurado

**Historia de usuario:** Como persona usuaria, quiero que dos modelos analicen mi foto de forma independiente, para obtener señales comparables sobre la identidad de la placa.

#### Criterios de aceptación

1. WHEN una imagen válida está lista para identificar, THE Servicio_de_Identificación SHALL consultar en paralelo al Modelo_Primario_A y al Modelo_Primario_B con la misma imagen y el mismo Contrato_JSON de salida.
2. THE Servicio_de_Identificación SHALL ejecutar las consultas en el backend y SHALL mantener las claves y credenciales exclusivamente del lado del servidor, sin incluirlas en el frontend, el repositorio, el Steering, los prompts ni los informes.
3. THE Contrato_JSON de respuesta SHALL incluir de forma explícita: `fabricante`, `familia`, `modelo_comercial`, `variante_fisica`, `sku`, `revision_hardware`, `presencia_de_placa`, `accesorios_visibles`, `evidencia_visual`, `datos_dudosos`, `componentes_dudosos` y `contradicciones`, con respuestas breves.
4. THE Contrato_JSON SHALL NOT incluir campos, niveles ni porcentajes de confianza autodeclarada, y los prompts SHALL NOT solicitarlos.
5. THE Contrato_JSON SHALL admitir `null` en todo dato desconocido.
6. THE Servicio_de_Identificación SHALL solicitar a los modelos un objeto JSON directo, breve y válido según el esquema, usando Structured Outputs cuando la API lo permita, y SHALL NOT aceptar un JSON codificado como cadena dentro de otro campo.
7. THE Servicio_de_Identificación SHALL NOT solicitar narraciones, Markdown ni razonamientos extensos.
8. THE Servicio_de_Identificación SHALL aplicar límites configurables de tokens y de tamaño de listas, de modo que no se trunque el JSON ni se pierdan evidencias decisivas.
9. WHEN llega una respuesta, THE Servicio_de_Identificación SHALL validarla contra el esquema antes de usarla.
10. IF una respuesta no cumple el esquema, THEN THE Servicio_de_Identificación SHALL descartarla, registrar el motivo y aplicar el número de reintentos configurado.
11. IF un modelo agota los reintentos, el tiempo límite o falla, THEN THE Servicio_de_Identificación SHALL continuar con el resultado del otro modelo y registrar el fallo como `proveedor_fallido`, sin interpretarlo como ausencia ni presencia de placa. THE Servicio_de_Identificación SHALL asignar `provisional` únicamente si existe un candidato razonable (modelo comercial no nulo, según la configuración), y SHALL NOT generar una identidad provisional si no existe.
12. IF ambos modelos fallan, THEN THE Sistema SHALL informar que no pudo completarse la identificación y ofrecer reintentar.
13. THE Servicio_de_Identificación SHALL permitir cambiar los identificadores de los modelos por configuración, sin modificar el flujo de identificación.
14. THE Servicio_de_Identificación SHALL solicitar los textos libres de las respuestas de los modelos en el idioma seleccionado por la persona usuaria, dentro de la misma consulta y sin inferencias adicionales de traducción, y SHALL preservar sin traducir los nombres oficiales, identificadores técnicos y códigos.
15. THE Servicio_de_Identificación SHALL indicar en el prompt la diferencia entre transcribir literalmente lo impreso (inscripciones, códigos) e inferir la identidad comercial a partir de la evidencia visual, y SHALL permitir proponer un modelo comercial razonable aunque su nombre no esté impreso en la placa. Una identidad inferida SHALL acompañarse de evidencia marcada como inferida y de un dato dudoso, y SHALL NOT presentarse como texto impreso. THE Servicio_de_Identificación SHALL NOT permitir que el modelo invente o complete SKU, revisiones ni códigos no visibles.
16. THE Servicio_de_Identificación SHALL solicitar que los accesorios añadidos (disipador, ventilador, carcasa, cables) se declaren únicamente en `accesorios_visibles`, separados de los componentes de la placa.

### Requisito 4: Comparación de resultados y contradicciones

**Historia de usuario:** Como persona usuaria, quiero que el sistema detecte cuándo los modelos no coinciden, para no recibir una identificación falsamente segura.

#### Criterios de aceptación

1. WHEN ambas respuestas son válidas, THE Servicio_de_Identificación SHALL comparar fabricante, modelo propuesto, evidencia visual, datos dudosos, componentes dudosos y contradicciones.
2. THE Servicio_de_Identificación SHALL registrar cada discrepancia relevante (conforme a los criterios 10 y 11 de este requisito) como una Contradicción trazable, con el valor propuesto por cada modelo.
3. THE Servicio_de_Identificación SHALL NOT considerar la coincidencia de los dos modelos como certificación automática de la identidad.
4. THE Servicio_de_Identificación SHALL tratar la Evidencia_Visual declarada por un modelo como afirmación pendiente de contraste con la fotografía, y SHALL NOT presentarla como hecho observado. Ningún dato devuelto por un modelo SHALL considerarse verificado exclusivamente por haber sido devuelto por una IA.
5. WHEN los modelos coinciden en el modelo comercial y, tras evaluar todos los atributos, no existe ninguna Contradicción relevante ni equivalencia no demostrada sobre atributos de identidad, THE Servicio_de_Identificación SHALL asignar el Estado_de_Identificación `candidata_consistente`. La coincidencia del modelo comercial SHALL NOT ocultar contradicciones sobre otros atributos.
6. WHEN existe evidencia suficiente para identificar el modelo comercial, THE Servicio_de_Identificación SHALL permitir esa identificación aunque `sku` o `revision_hardware` sean `null`, listándolos como pendientes, y su ausencia SHALL NOT impedir el estado `candidata_consistente`. IF persisten datos dudosos que afectan al propio modelo comercial, THEN THE Servicio_de_Identificación SHALL mantener el estado en `provisional` y listar esos rasgos como pendientes.
7. WHEN existen discrepancias relevantes entre modelos que afectan la identidad de la placa, THE Servicio_de_Identificación SHALL asignar `ambigua` y pasar a la evaluación de candidatos del Requisito 5.
8. THE Servicio_de_Identificación SHALL NOT inventar SKU, revisión, conectores, componentes, dimensiones ni posiciones que ningún modelo haya aportado.
9. THE Servicio_de_Identificación SHALL distinguir en el resultado fabricante, familia, modelo comercial, variante física, SKU y revisión de PCB, y SHALL representar con `null` los que no pudo determinar.
10. WHEN un atributo es desconocido (`null`) en un modelo y conocido en el otro, THE Servicio_de_Identificación SHALL NOT tratarlo por sí solo como Contradicción, y SHALL conservar el valor conocido como afirmación no verificada de un solo modelo.
11. THE Servicio_de_Identificación SHALL NOT tratar como Contradicción las diferencias ortográficas superficiales (mayúsculas, diacríticos, espaciado y separadores), y SHALL preservar números, sufijos, variantes y términos que puedan distinguir modelos. IF dos valores difieren pero podrían ser alias, THEN THE Servicio_de_Identificación SHALL conservarlos como posible equivalencia no demostrada, y SHALL NOT tratarlos como equivalentes confirmados ni como Contradicción.
12. THE Servicio_de_Identificación SHALL aplicar reglas de comparación genéricas, y SHALL NOT introducir en esta etapa un catálogo de reglas específicas por placa.
13. THE Servicio_de_Identificación SHALL evaluar todas las Contradicciones relevantes antes de asignar el Estado_de_Identificación final, y SHALL distinguir las Contradicciones entre modelos, entre imágenes o declaradas por un modelo, de las Contradicciones con evidencia verificable. Esta Spec no produce las segundas, que corresponden a la verificación documental posterior.
14. THE Servicio_de_Identificación SHALL distinguir las diferencias de nomenclatura o de clasificación (por ejemplo, la familia o serie) de las contradicciones reales mediante una lista configurable de atributos de clasificación (por defecto, `familia`). Una diferencia en esos atributos SHALL registrarse como hallazgo (`diferencia_de_clasificacion`, o `equivalencia_no_demostrada` cuando podría tratarse de un alias), SHALL NOT constituir una Contradicción, SHALL NOT impedir `candidata_consistente` ni disparar la evaluación de candidatos. Esta regla es genérica y SHALL NOT depender de catálogos por fabricante o por placa.

### Requisito 5: Evaluación de candidatos y solicitud de evidencia adicional

**Historia de usuario:** Como persona usuaria, quiero que, ante dudas, el sistema evalúe las alternativas o me pida otra foto, para llegar a una identificación razonable sin forzar una respuesta.

#### Criterios de aceptación

1. WHEN el Estado_de_Identificación es `ambigua` y existen exactamente dos candidatos, ambos propuestos sobre la misma fotografía, con una discrepancia de identidad entre modelos (conflicto arbitrable), THE Servicio_de_Identificación SHALL invocar a Gemini_Decision con las imágenes en las que ambos candidatos aparecen y esos dos candidatos, y SHALL NOT invocarlo en ningún otro caso. En particular, SHALL NOT invocarlo cuando un modelo aporta un candidato razonable y el otro no puede identificar la placa, cuando hay más de dos candidatos, ni para arbitrar entre identidades propuestas sobre fotografías distintas (Requisito 5.11).
2. THE Servicio_de_Identificación SHALL presentar a Gemini_Decision únicamente las dos alternativas en conflicto, y SHALL NOT incluir una opción «ninguna de las anteriores». IF el resultado de Gemini_Decision es un empate exacto entre las dos alternativas, THEN THE Servicio_de_Identificación SHALL tratarlo como respuesta no utilizable, porque la API desempata por clave alfabética y eso favorecería a una alternativa de forma arbitraria. Esta regla no es un umbral de confianza.
3. THE Sistema SHALL definir en Design el contrato de entrada y salida de Gemini_Decision conforme a su contrato nativo, verificado previamente, y SHALL normalizar su respuesta al modelo interno mediante un adaptador. THE Sistema SHALL NOT usar porcentajes de confianza como criterio de aceptación.
4. WHEN Gemini_Decision selecciona un candidato, THE Servicio_de_Identificación SHALL asignar `provisional` con ese candidato, todavía no verificado, y SHALL conservar las observaciones originales, el resultado del arbitraje y las Contradicciones pendientes. La discrepancia original entre modelos SHALL NOT impedir por sí sola seleccionar un candidato. IF el arbitraje no resuelve la discrepancia (no devuelve una respuesta utilizable), THEN THE Servicio_de_Identificación SHALL mantener el estado `ambigua`. La selección SHALL permanecer provisional y requerir verificación documental.
5. IF persiste la ambigüedad tras el arbitraje, THEN THE Sistema SHALL solicitar otra fotografía indicando qué zona o rasgo aportaría la evidencia faltante, salvo que ya se haya alcanzado el número máximo de fotografías (en cuyo caso SHALL NOT solicitar más). IF no existen candidatos razonables, THEN THE Sistema SHALL solicitar evidencia adicional sin consumir una consulta a Gemini_Decision.
6. WHEN se recibe una fotografía adicional, THE Servicio_de_Identificación SHALL analizar cada fotografía nueva de forma independiente, sin condicionar a los modelos con identidades propuestas anteriormente, e integrar después las observaciones acumuladas mediante el comparador, conservando su procedencia por imagen y por modelo. THE Servicio_de_Identificación SHALL reutilizar o reenviar imágenes anteriores únicamente cuando sea necesario para resolver una discrepancia.
7. IF se alcanza el número máximo de rondas configurado sin resolver la ambigüedad, THEN THE Sistema SHALL terminar con el Estado_de_Identificación `ambigua` si existen candidatos, `placa_desconocida` si hay placa pero no existe ningún candidato razonable, o `presencia_indeterminada` si la presencia nunca pudo establecerse, y conservar en ambos casos los candidatos y las contradicciones.
8. THE Sistema SHALL conservar los candidatos descartados con el motivo del descarte.
9. IF hay una placa visible y no existe ningún candidato razonable, THEN THE Sistema SHALL admitir el estado `placa_desconocida` sin forzar una coincidencia.
10. THE Sistema SHALL ofrecer, tras un resultado, las acciones «Agregar foto de esta misma placa» (misma identificación) e «Identificar otra placa» (identificación nueva), y una identificación nueva SHALL ser una sesión independiente que no conserva observaciones, candidatos ni fotografías de identificaciones anteriores.
11. IF una fotografía adicional produce evidencias de identidad incompatibles con las de fotografías anteriores de la misma identificación (Contradicción entre imágenes), THEN THE Servicio_de_Identificación SHALL indicar un posible cambio de placa, distinto de una discrepancia entre modelos, asignar `ambigua`, SHALL NOT elegir arbitrariamente una identidad ni descartar identidades válidas, SHALL NOT invocar a Gemini_Decision ni solicitar más fotografías, y SHALL informar el conflicto.
12. WHEN existe un posible cambio de placa y la persona usuaria lo solicita, THE Sistema SHALL analizar la última fotografía por separado, en una identificación nueva que reutiliza las respuestas ya obtenidas y SHALL NOT realizar consultas nuevas a modelos. La identificación original conserva sus demás fotografías.

### Requisito 6: Resultado de identificación y presentación

**Historia de usuario:** Como persona usuaria, quiero ver qué se identificó, con qué evidencia y qué falta confirmar, para entender cuánto puedo confiar en el resultado.

#### Criterios de aceptación

1. WHEN termina la identificación, THE Sistema SHALL mostrar la Identidad_Candidata, el Estado_de_Identificación, la Evidencia_Visual, los Datos_Dudosos y las Contradicciones.
2. THE Sistema SHALL distinguir todos los Estados_de_Identificación, incluido `candidata_consistente`, de una identidad documentalmente confirmada, y SHALL NOT presentar ninguno como identificación confirmada.
3. THE Sistema SHALL indicar que la confirmación definitiva depende de la verificación documental posterior.
4. THE Sistema SHALL exponer el resultado a módulos posteriores mediante un Contrato_JSON versionado, con campos opcionales y versión de formato.
5. THE Sistema SHALL NOT reutilizar resultados de identificaciones anteriores para una imagen nueva a partir de coincidencias parciales de nombre.
6. THE Sistema SHALL ofrecer la interfaz en inglés y español con un selector de idioma, y estar estructurado para admitir traducciones adicionales.
7. THE Sistema SHALL ofrecer los controles de la interfaz de forma accesible por teclado y con etiquetas legibles por lectores de pantalla.
8. THE Sistema SHALL agrupar las evidencias coincidentes de los dos modelos en una sola entrada, conservando el modelo y la fotografía de procedencia de cada afirmación.
9. THE Sistema SHALL presentar los accesorios añadidos en una sección separada de los componentes y la evidencia de la placa, con su procedencia.

### Requisito 7: Costos, tiempos y trazabilidad de consultas

**Historia de usuario:** Como responsable del proyecto, quiero controlar y auditar el gasto de las consultas a IA, para evitar costos inesperados.

#### Criterios de aceptación

1. THE Servicio_de_Identificación SHALL registrar por cada consulta: modelo, duración, tokens, Costo_Estimado y, por separado, Costo_Informado cuando el proveedor lo informe.
2. WHERE el proveedor no informe costo o tokens, THE Servicio_de_Identificación SHALL registrar el dato como desconocido y SHALL NOT inferir costos a partir de la latencia.
3. THE Servicio_de_Identificación SHALL aplicar límites configurables de tiempo, reintentos y gasto por identificación, y SHALL NOT permitir reintentos ilimitados: el número máximo de reintentos es finito y configurable.
4. WHEN va a iniciar cualquier inferencia (consultas paralelas, reintentos y Gemini_Decision), THE Servicio_de_Identificación SHALL reservar de forma atómica el costo en el Presupuesto por identificación y en el Presupuesto global de pruebas reales, de modo que solicitudes concurrentes no puedan superarlos, y SHALL comprobar primero el Presupuesto restante mediante una estimación conservadora del costo. IF el Costo_Estimado excede el Presupuesto restante, THEN THE Servicio_de_Identificación SHALL no ejecutar la consulta, informar el motivo (`presupuesto_agotado`) y mantener un resultado parcial cuando exista.
5. THE Servicio_de_Identificación SHALL verificar los identificadores reales de los modelos, su disponibilidad y sus tarifas antes de la primera llamada real, y SHALL NOT realizar llamadas reales sin que la usuaria haya autorizado explícitamente un conjunto acotado de pruebas reales con un Presupuesto máximo. Dentro del Presupuesto aprobado, THE Sistema SHALL NOT requerir autorización manual por cada inferencia.
6. THE Servicio_de_Identificación SHALL NOT incluir claves ni credenciales en registros, informes ni respuestas al frontend.
7. THE Servicio_de_Identificación SHALL incluir en la estimación todos los tokens facturables, incluidos los de razonamiento cuando el modelo los genere, y SHALL NOT considerar gratuita una consulta fallida o cancelada, salvo que se confirme que fue rechazada antes de procesarse.
8. THE Sistema SHALL ignorar o consolidar solicitudes duplicadas, y SHALL limitar la memoria, el número de sesiones simultáneas y el tiempo de conservación de las imágenes, eliminándolas al vencer la sesión.
9. THE Sistema SHALL mantener deshabilitadas las llamadas reales hasta que la usuaria autorice un presupuesto de pruebas acotado.
10. THE Sistema SHALL distinguir en el control de llamadas las solicitudes intentadas de las facturadas: una solicitud rechazada antes de procesarse (rechazo previo confirmado) cuenta como intentada y SHALL NOT contar como facturada, y el límite global de llamadas SHALL aplicarse sobre las facturadas.
11. THE Sistema SHALL registrar por cada consulta el `finishReason` informado por el proveedor y, ante JSON inválido, el motivo exacto del análisis, y SHALL incluirlos en el diagnóstico legible, indicando cuando la respuesta se cortó por el límite de tokens de salida.

### Requisito 8: Extensibilidad y pruebas

**Historia de usuario:** Como desarrolladora, quiero que nuevas casuísticas se incorporen sin romper las anteriores, para que el sistema crezca de forma controlada.

#### Criterios de aceptación

1. THE Sistema SHALL definir los proveedores de IA detrás de una interfaz común, de modo que puedan reemplazarse sin modificar el flujo de identificación.
2. THE Sistema SHALL expresar las reglas genéricas de aceptación (por ejemplo, qué niveles de atributo son de identidad y qué contradicciones son decisivas) como datos o configuración versionada, y SHALL NOT codificar excepciones para nombres de placas particulares ni introducir un catálogo de reglas por placa en esta etapa.
3. THE Sistema SHALL ofrecer Proveedores_Simulados que permitan ejecutar pruebas deterministas sin llamadas reales.
4. THE Sistema SHALL mantener separadas las pruebas con proveedores simulados de las pruebas de integración reales, y estas últimas SHALL ejecutarse únicamente con autorización expresa.
5. WHEN se incorpore una casuística nueva, THE equipo SHALL registrar condición de entrada, evidencia observada, regla incorporada, limitaciones, prueba de regresión y efecto sobre otras placas.
6. THE conjunto de pruebas deterministas SHALL cubrir como mínimo: coincidencia de modelos, discrepancia, falla de un modelo, falla de ambos, respuesta con JSON inválido, imagen sin placa, imagen con disipador, placa desconocida, modelos casi idénticos, dato desconocido en un modelo y conocido en otro (no es contradicción), diferencias ortográficas superficiales (no son contradicción), posibles alias (equivalencia no demostrada), coincidencia incorrecta entre modelos, discrepancia irrelevante para la identidad, ausencia de placa, presencia desconocida, falsas equivalencias de nombres, contradicciones entre variantes, resolución mediante Gemini_Decision, fotografías adicionales que contradicen identificaciones anteriores, solicitudes concurrentes que intentan superar el presupuesto, agotamiento del presupuesto, diferencias de clasificación (familia) que no son contradicción, un candidato frente a un modelo que no identifica (sin Decision), conflicto de exactamente dos candidatos, posible cambio de placa con separación sin consultas nuevas, y la repetición determinista de respuestas reales ya registradas (sin inferencias nuevas).
7. THE Sistema SHALL NOT presentar una prueba omitida o simulada como validación de una integración real.

## Preguntas abiertas

Las siguientes decisiones no están resueltas y deben cerrarse con la usuaria antes o durante el diseño. No se han asumido valores.

1. Identificadores (`gemini-3.5-flash-lite`, `gemini-3.8-flash`, `gemini-decision-1`) y tarifas: verificados en la documentación oficial el 2 de diciembre de 2026. La tarifa de `gemini-3.8-flash` cambia el 1 de enero de 2027, por lo que debe ser configurable por fecha (Requisito 7.5). Pendiente: disponibilidad real en la cuenta de la usuaria.
2. Valores de los límites configurables: tamaño y formatos de imagen, tiempo, reintentos, gasto y rondas máximas (Requisitos 1, 3, 5, 7). Validados con pruebas reales: resolución mínima 128 × 128, recomendada 640 × 480, `salida_max` 2048 y `razonamiento_max` 1024.
3. Criterios concretos de «rasgo distintivo» y «contradicción decisiva», pendientes de calibración con muestras reales (Requisitos 4 y 5).
4. Pendiente de verificación en implementación (sin llamadas pagas): tipos TypeScript exactos de `decisions.create` en la versión instalada del SDK y bloques de imagen en línea (Requisito 5.3).
5. Número máximo de fotografías por identificación y política de conservación de las imágenes (depende de la decisión de persistencia, aún pendiente).
6. Fórmula de la estimación conservadora de costo, tamaño del conjunto acotado de pruebas reales y su Presupuesto máximo (Requisito 7).

## Referencias

- Steering `architecture`, secciones 2, 3 (módulos A y B), 5, 7 y 7.1.
- Bitácora de pruebas de Gemini (fuente interna indicada en el Steering, sección 8). No se consultó para redactar este borrador.
