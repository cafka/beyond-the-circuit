// Comprobación de tipos (solo compilación, sin llamadas): tarea 1.1 de visual-identification-reliability.
// Confirma que el SDK instalado declara estos campos. No se importa desde código de ejecución.
import {
  ThinkingLevel,
  type GenerateContentConfig,
  type GenerateContentResponseUsageMetadata,
  type ThinkingConfig,
} from '@google/genai';
import { NIVELES_RAZONAMIENTO } from '../config';

export const conNivel: ThinkingConfig = { thinkingLevel: ThinkingLevel.LOW };
export const conPresupuesto: ThinkingConfig = { thinkingBudget: 1024 };
export const conAmbos: ThinkingConfig = { thinkingLevel: ThinkingLevel.LOW, thinkingBudget: 1024, includeThoughts: false };
export const configuracion: GenerateContentConfig = { thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL } };
export const niveles: ThinkingLevel[] = [
  ThinkingLevel.MINIMAL,
  ThinkingLevel.LOW,
  ThinkingLevel.MEDIUM,
  ThinkingLevel.HIGH,
];

// Tarea 3.3: cada nivel configurable existe en el enum ThinkingLevel del SDK (si no, tsc falla).
export const nivelesConfigurables: ThinkingLevel[] = NIVELES_RAZONAMIENTO.map((n) => ThinkingLevel[n]);

// Control negativo: si los tipos fueran laxos, esta directiva quedaría sin uso y tsc fallaría.
// @ts-expect-error campo inexistente en ThinkingConfig
export const campoInexistente: ThinkingConfig = { thinkingLevell: ThinkingLevel.LOW };

export function tokensDeRazonamiento(uso: GenerateContentResponseUsageMetadata): number | undefined {
  return uso.thoughtsTokenCount;
}
