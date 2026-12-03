---
inclusion: always
---

# Beyond the Circuit — Arquitectura general y principios de extensibilidad

*Documento de contexto para Kiro · Versión 1.3 propuesta para revisión · 2 de diciembre de 2026*

> **Nota de sustitución — decisión de la propietaria del 2 de diciembre de 2026:** la política de consumo global y ejecución segura definida en las secciones 7.1 y 7.3 sustituye cualquier exigencia previa de autorización, manifiesto, revisión, aprobación o reserva por operación para recuperación pública HTTPS, conversión local gratuita y admisión E2E real.

## 1. Objetivo y propósito

Beyond the Circuit es una aplicación educativa para reconocer placas electrónicas a partir de fotografías, investigar su documentación oficial, representar su geometría y componentes con el grado de fidelidad que la evidencia permita y ofrecer una exploración interactiva mediante fichas didácticas. Debe funcionar con placas de distintos fabricantes, familias, generaciones y niveles de documentación. El sistema no debe limitarse a las placas usadas durante las pruebas.  
Este documento describe la visión general y los límites arquitectónicos. No es una orden de implementar ni reemplaza las especificaciones funcionales que se elaborarán después. Kiro debe usarlo como contexto persistente y desarrollar cada módulo mediante Specs revisables, evitando repetir investigaciones ya documentadas.

## 2. Principios no negociables

Generalización antes que casos particulares: las diferencias entre placas se expresarán mediante datos, reglas y adaptadores configurables, no como condiciones especiales repartidas por el código. El sistema deberá poder sumar nuevas casuísticas sin reescribir la identificación, la gestión de evidencias o la visualización.  
Evidencia antes que apariencia: separar hechos observados, información confirmada por documentación, inferencias con justificación y datos desconocidos. No inventar SKU, revisiones, conectores, componentes, dimensiones, posiciones ni alturas. Una placa parcialmente identificada puede seguir siendo útil, pero no debe presentarse como confirmada.  
Independencia de módulos: reconocimiento, búsqueda documental, interpretación técnica, geometría, visualización, catálogo y educación deben tener contratos de datos claros. Las fuentes, proveedores de IA, motores 3D y métodos de reconstrucción podrán reemplazarse sin cambiar el flujo completo.

### 2.1. Plataforma y tecnologías acordadas

Aplicación web responsive, utilizable en teléfonos y computadoras. Frontend: React y TypeScript; Three.js para la visualización e interacción 3D. No desarrollar aplicaciones móviles nativas en esta etapa. La cámara del navegador requiere HTTPS o localhost y debe contar con alternativa de carga de imágenes locales.

Las consultas a Gemini, la verificación documental y el procesamiento técnico se realizarán mediante servicios de backend con contratos de entrada y salida validados. Las claves y credenciales se gestionarán exclusivamente del lado del servidor; no incluirlas en el frontend, repositorio, Steering, prompts ni informes. Framework de backend, persistencia, almacenamiento, hosting y herramientas de procesamiento CAD: decisiones pendientes de diseño. No copiar código ni arquitectura de Inside the Circuit para desarrollar los módulos nuevos; reutilizar únicamente conocimientos y resultados de investigación documentados.

## 3. Arquitectura funcional propuesta

Módulo A — Entrada y validación de imágenes. Captura desde cámara o selección de archivo; comprobación de que haya una placa visible; manejo de imágenes borrosas, perspectivas, accesorios, disipadores, coolers y obstrucciones. Recomendar una vista cenital, pero nunca exigir desmontar hardware. Admitir fotos adicionales o referencias cuando aporten información.  
Módulo B — Identificación de la placa. Según el acuerdo de diseño vigente, consultar Gemini 3.5 Lite y 3.8 Flash en paralelo, usando una misma imagen y contratos JSON estructurados. Comparar fabricante, modelo propuesto, evidencias observadas, datos dudosos y contradicciones. No solicitar ni incluir campos, niveles ni porcentajes de confianza autodeclarada en el prompt o en el contrato JSON. Solicitar evidencia_visual, datos_dudosos, componentes_dudosos y contradicciones; usar null para datos desconocidos. Ante discrepancias, evaluar candidatos con Gemini Decision —incluida la alternativa «ninguna de las anteriores»— y, si persiste la ambigüedad, solicitar otra fotografía. No considerar la coincidencia de dos modelos una certificación automática.  
Módulo C — Localización y verificación de fuentes. Con la identidad candidata, consultar catálogos y, prioritariamente, documentación oficial del fabricante: páginas de producto, esquemas, pinouts, BOM, dimensiones mecánicas, modelos CAD/STEP y notas de revisión. Distinguir fabricante, familia, modelo comercial, variante física, SKU, revisión de PCB, identificadores de software y accesorios. Guardar fuente, enlace, fecha y alcance de cada evidencia.  
Módulo D — Normalización técnica y registro de evidencias. Construir un modelo interno común para placa, conectores, componentes, posiciones, dimensiones, orientaciones, materiales, caras, etiquetas, archivos y estado de verificación. Cada atributo debe incluir valor, unidad cuando corresponda, origen, calidad y condición de desconocido si falta información. Las contradicciones deben quedar visibles y trazables.  
Módulo E — Geometría y motor visual 3D. Priorizar CAD oficial cuando exista. Si no se dispone de CAD oficial utilizable, registrar el motivo y evaluar fuentes alternativas. Un fallo de descarga (403, 404 o timeout) o conversión no demuestra inexistencia de CAD. Reconstruir solo partes con dimensiones o relaciones geométricas respaldadas. Si faltan alturas, usar geometría plana o representaciones parciales: no inventar volumen por estética. Separar importación/conversión de geometría del renderizado e interacción; contemplar caras frontal y posterior y accesorios como elementos separados de la identidad de la placa.  
Módulo F — Componentes y contenido educativo. Permitir selección, resaltado, rótulos y fichas basadas en evidencias, con lenguaje accesible y enlaces al respaldo técnico. Si la cobertura de componentes es baja, ofrecer una ruta educativa parcial sin simular datos inexistentes. Soportar traducciones y diferentes niveles de detalle.  
Módulo G — Catálogo, persistencia y estado. Guardar identificaciones, candidatos descartados, fuentes, modelos geométricos, fichas y resultados de procesamiento. Evitar que cachés o registros previos hagan pasar una placa nueva por una conocida. Permitir reanalizar cuando se incorpore nueva información y conservar trazabilidad de cambios.

## 4. Diferentes niveles de documentación del fabricante

Nivel A — Placas con CAD oficial. Existen archivos CAD, STEP o recursos mecánicos oficiales, además de esquemas y medidas. Primer foco del desarrollo: usar estas placas como casos de referencia para probar la importación y la visualización fiel, así como el proceso completo desde foto hasta fichas.  
Nivel B — Placas sin CAD pero con documentación técnica. Existen esquemas, pinout, dimensiones, fotos de producto o listas de componentes. Producir representación parcial verificable, con adaptadores para interpretar esas fuentes; no convertir automáticamente una fotografía en geometría exacta.  
Nivel C — Documentación parcial, antigua o contradictoria. Puede haber fotos, nombres comerciales ambiguos, revisiones descatalogadas, datos incompletos o documentos de terceros. Registrar niveles de certeza por atributo, identificar faltantes y evitar reconstrucciones falsas. La falta de CAD no debe bloquear la incorporación al catálogo, pero sí limitar el detalle visual garantizado.  
Estos niveles no son clases cerradas. Una misma placa puede aportar CAD para la PCB y carecer de información sobre un conector o una revisión concreta. Las decisiones se tomarán por recurso y por atributo, no mediante una única etiqueta global de «placa completa/incompleta».

## 5. Evolución incremental y nuevas casuísticas

La arquitectura debe absorber nuevas variantes que surjan en las pruebas: placas con o sin pines soldados; modelos casi idénticos; accesorios que ocultan componentes; múltiples revisiones; serigrafías distintas; nombres comerciales que no equivalen a SKU; documentación de calidad desigual; ausencia de CAD; piezas con altura desconocida; reversos no fotografiados; fuentes contradictorias y placas desconocidas.  
Para cada casuística nueva se registrarán: condición de entrada, evidencia observada, regla o adaptador incorporado, limitaciones, pruebas de regresión y efecto sobre otras placas. Extender mediante estrategias o plugins de fuente y reglas versionadas; no resolver una excepción rompiendo casos que ya funcionaban. El conjunto de pruebas crecerá con cada aprendizaje.  
Modelo de datos extensible: los registros de identidad y geometría deben admitir campos opcionales, vínculos a varias fuentes, listas de hipótesis, estados de procesamiento y versiones de formato. Los campos críticos no verificados se representarán explícitamente como desconocidos; los cambios de esquema deben ser compatibles con registros previos o contar con migración.

## 6. Primera etapa y orden de trabajo

El plazo inicial es corto (aproximadamente cuatro días). No intentar implementar de golpe una plataforma exhaustiva. Primero acordar estructura, contratos y pruebas mínimas; luego seleccionar una o pocas placas con CAD oficial para demostrar el recorrido completo; después incorporar nuevas casuísticas gradualmente. Mantener las partes pendientes registradas, sin declarar robustez que aún no se probó. Los módulos A–G definen el alcance arquitectónico del desarrollo nuevo, no la obligación de implementarlos todos en la primera entrega. La primera Spec se limita a entrada e identificación visual. No avanzar a otros módulos hasta aprobar la siguiente Spec.  
Secuencia recomendada en Kiro: (1) revisar esta arquitectura general; (2) crear Specs acotadas por módulo, comenzando por identificación y búsqueda documental; (3) aprobar requisitos, diseño y tareas antes de implementar; (4) integrar verticalmente un caso real con CAD oficial; (5) ejecutar pruebas de regresión sobre varias placas y fotografías difíciles. Evitar investigaciones redundantes y generación de código antes de validar cada Spec.

## 7. Contratos e invariantes para la implementación

Los modelos de IA deben entregar exclusivamente un objeto JSON directo, breve y válido según el esquema, no otro JSON codificado como cadena dentro de un campo response. Usar Structured Outputs cuando la API lo permita. No solicitar narraciones, Markdown ni razonamientos extensos. Limitar de forma configurable los tokens y el tamaño de las listas sin perder evidencias decisivas ni truncar el JSON. Los valores desconocidos admiten null. La aplicación validará el esquema y distinguirá campos de identidad, datos faltantes, componentes dudosos, evidencia y contradicciones. Las evidencias que mencione un modelo no son automáticamente hechos observados: se contrastarán con la foto o con documentación.  
Antes de aceptar una identidad, comprobar que no existan contradicciones decisivas con características distintivas verificables. Si sigue habiendo ambigüedad, mostrar la identificación como provisional o solicitar más evidencia. Una coincidencia entre modelos es una señal útil, no una prueba definitiva.  
La elección del modelo 3D y su nivel de detalle debe derivarse de fuentes y medidas disponibles. Nunca exigir a una persona retirar un cooler, componentes o conexiones para obtener una foto. Mantener separación de responsabilidades y evitar excepciones codificadas para nombres particulares de placas.

### 7.1. Costos y validación incremental

Los modelos serán configurables e intercambiables. Verificar sus identificadores reales, disponibilidad y tarifas antes de invocar las APIs. Los usos de Gemini y de otros servicios externos de IA pagos compartirán un único límite global de consumo configurable y un libro de costos, ambos aplicados del lado del servidor. Registrar por consulta modelo, duración, tokens y costo cuando estén disponibles; no inferir costo a partir de la latencia. La admisión de una llamada paga dependerá del límite global vigente y no de aprobaciones, manifiestos ni reservas por llamada. Usar proveedores simulados para las pruebas deterministas y etiquetar de forma inequívoca los resultados reales, simulados y de fixture; ningún resultado simulado o de fixture podrá presentarse como real. Una prueba omitida, simulada o basada en fixtures no valida una integración real.

### 7.2. Ejecución de validaciones en Windows

Ejecutar desde la raíz del repositorio. Al inicio de cada nueva sesión de ejecución que necesite Node o npm, establecer `$env:Path = "$PWD\.tools\node;$env:Path"` y, a continuación, usar el comando incluido `.\.tools\node\npm.cmd`. Los scripts de prueba de los paquetes ya incluyen `--run`; pasar únicamente la ruta de la prueba después de `--`, usando rutas correctas para el directorio de trabajo. Limitar las validaciones enfocadas a 120 segundos. Ante fallos repetidos de la herramienta, detener los reintentos y proporcionar el comando manual exacto.

### 7.3. Recuperación pública, conversión local y reintentos

El descubrimiento y la descarga de documentación y CAD mediante HTTPS público, la conversión local y gratuita de STEP a GLB y la admisión de recorridos E2E reales no requieren autorización por operación, manifiesto de revisión, aprobación monetaria ni reserva de intento. Los manifiestos y preflight pueden conservarse como artefactos opcionales de reproducibilidad o depuración, pero no condicionan la ejecución en tiempo de operación.

Las credenciales permanecerán en el servidor. La recuperación de recursos conservará HTTPS y controles contra SSRF, resolución DNS o IP no permitida, redirecciones inseguras, tamaños o tiempos excedidos y concurrencia fuera de límite. Los artefactos conservarán sumas de comprobación, verificaciones de integridad y cuarentena; la persistencia conservará integridad SQL, procedencia de fuentes y registro operativo. El límite global y el libro de costos definidos en 7.1 regirán todo uso pago de IA externa.

Los fallos históricos permanecerán como evidencia inmutable, pero no bloquearán de forma permanente un nuevo intento válido. La idempotencia impedirá duplicar trabajo ya completado con éxito sin convertir un fallo previo en una prohibición de reintento.

## 8. Evidencia existente y decisiones aún abiertas

Las pruebas comparativas de Gemini, los errores de reconocimiento de la Coral, los casos con disipador, las discrepancias de modelo y los problemas con Structured Outputs se registraron en una bitácora de trabajo. Fuente interna: https://docs.google.com/document/d/1kgyRejqKl3aNa5VOmMjXLp71IEdhWO_5Zql253FBR5g/edit  
Decisiones pendientes: calibración con muestras reales de los criterios de aceptación, verificación de los identificadores exactos de API y costos/latencia, elección de formatos y adaptadores CAD, diseño detallado de los contratos y alcance final de la demostración. No presentar estos puntos como resueltos.

## 9. Instrucción de uso para Kiro

Este texto es contexto arquitectónico permanente, no un prompt que autorice implementación. Referenciar este Steering desde las Specs. Mientras la etapa de configuración no esté aprobada, no generar código, iniciar Specs, instalar dependencias, llamar APIs ni iniciar agentes o workflows. Una vez autorizada la primera Spec, comenzar únicamente por Requirements y solicitar aprobación explícita antes de pasar a Design, luego a Tasks y finalmente a la implementación. No dar una aprobación por supuesta. Los hooks de shell efectuarán comprobaciones deterministas; no deben modificar código ni invocar servicios externos por iniciativa propia. No debe suponer que todas las placas disponen de los mismos archivos, ni imponer un formato único de documentación, ni codificar solo para los ejemplos iniciales.


## 10. Metodología operativa para la entrega funcional

Estas reglas se aplican a Kiro y a todos sus subagentes durante la implementación aprobada:

- Usar Git y los logs existentes como evidencia principal del desarrollo.
- Actualizar el estado de las tareas con el mínimo registro necesario.
- No generar informes individuales de validación ni documentación redundante.
- No delegar tareas exclusivamente administrativas a subagentes.
- No calcular huellas adicionales únicamente para registrar resultados de pruebas.
- Evitar releer documentos que no hayan cambiado.
- Postergar pruebas exhaustivas, refinamientos y optimizaciones que no sean imprescindibles para el funcionamiento inmediato.
- Concentrar el trabajo en código funcional, integración entre módulos y resultados reales observables.
- Conservar la trazabilidad de las fuentes documentales, las medidas de seguridad existentes y la aplicación del límite global de consumo con su libro de costos para IA externa paga.

La prioridad operativa es completar el primer ciclo funcional con recuperación documental, descubrimiento y conversión CAD a GLB, visualización 3D, asociación de componentes, fichas educativas y persistencia en el catálogo. Las pruebas omitidas o postergadas deben permanecer registradas sin declararse aprobadas.
