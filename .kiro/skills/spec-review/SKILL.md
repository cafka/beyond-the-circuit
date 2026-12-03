---
name: spec-review
description: Audita requisitos, diseños y tareas de una Spec de Beyond the Circuit antes de su aprobación. Usar cuando se solicite revisar, validar o auditar una Spec, requirements.md, design.md o tasks.md.
---

# Revisión de especificaciones

## Objetivo

Detectar defectos antes de la implementación, minimizar
retrabajo y asegurar el cumplimiento de la arquitectura
vigente del proyecto.

## Procedimiento

1. Identificar la Spec y la fase que se solicita revisar.
2. Consultar el Steering aplicable.
3. Leer únicamente los documentos necesarios para la revisión.
4. Contrastar la propuesta con las decisiones aprobadas.
5. Identificar contradicciones, omisiones, supuestos no
   verificados y funcionalidades fuera de alcance.

## Revisión de requisitos

- Verificar que los requisitos sean claros y comprobables.
- Comprobar los criterios de aceptación.
- Identificar casos negativos y condiciones de error.
- Detectar ambigüedades y requisitos contradictorios.
- No introducir funcionalidades no solicitadas.
- Separar requisitos funcionales de decisiones técnicas.

## Revisión del diseño

- Verificar responsabilidades y límites de cada módulo.
- Comprobar contratos de entrada y salida.
- Verificar trazabilidad entre requisitos y diseño.
- Detectar acoplamientos y dependencias innecesarias.
- Evaluar extensibilidad y generalización.
- Detectar reglas específicas para placas particulares.
- Comprobar el tratamiento de incertidumbre y errores.
- Identificar riesgos de seguridad, rendimiento y costos.
- Distinguir tecnologías verificadas de propuestas pendientes.

## Revisión de tareas

- Verificar correspondencia con requisitos y diseño.
- Comprobar dependencias y orden de ejecución.
- Exigir resultados observables por tarea.
- Identificar pruebas necesarias y posibles regresiones.
- Detectar tareas duplicadas o fuera de alcance.
- Separar tareas imprescindibles de mejoras opcionales.

## Optimización de recursos

- Reutilizar investigaciones y decisiones documentadas.
- Evitar investigaciones redundantes.
- No regenerar documentos completos por cambios menores.
- No cargar archivos ajenos a la revisión.
- Priorizar defectos con impacto real.
- No abrir subagentes ni workflows sin autorización.

## Formato del informe

Presentar exclusivamente:

1. Resultado: APTO PARA APROBACIÓN o REQUIERE CORRECCIONES.
2. Hallazgos clasificados:
   - CRÍTICO: impide aprobar.
   - IMPORTANTE: requiere resolución o aceptación explícita.
   - MENOR: mejora no bloqueante.
3. Referencia exacta al requisito o sección afectada.
4. Motivo y corrección mínima propuesta.
5. Decisiones pendientes de la usuaria.

Si no hay defectos relevantes, indicarlo sin generar
observaciones artificiales.

## Restricciones

La revisión es de solo lectura.

No modificar archivos, generar código, ejecutar tareas,
instalar dependencias, invocar APIs externas ni avanzar
a la siguiente fase sin autorización explícita.

La aprobación definitiva corresponde exclusivamente
a la usuaria.