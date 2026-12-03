import type { Sesion } from "./sesion";

export interface LimitesSesiones {
  max_simultaneas: number;
  max_bytes_totales: number;
  vencimiento_ms: number;
}

/**
 * Almacén en memoria de sesiones (design.md D3, §9.7). Al vencer una sesión se elimina con
 * sus imágenes. Nada se escribe en disco.
 */
export class SessionStore {
  private sesiones = new Map<string, Sesion>();

  constructor(private readonly limites: LimitesSesiones, private readonly ahora: () => number = Date.now) {}

  /** Elimina las sesiones vencidas (sin ronda en curso). */
  purgar(): void {
    const t = this.ahora();
    for (const [id, s] of this.sesiones) {
      if (!s.en_curso && t - s.ultimo_acceso_ms > this.limites.vencimiento_ms) {
        s.imagenes = [];
        s.bytes = 0;
        this.sesiones.delete(id);
      }
    }
  }

  get(id: string): Sesion | undefined {
    this.purgar();
    const s = this.sesiones.get(id);
    if (s) s.ultimo_acceso_ms = this.ahora();
    return s;
  }

  hayLugar(): boolean {
    this.purgar();
    return this.sesiones.size < this.limites.max_simultaneas;
  }

  agregar(s: Sesion): void {
    this.sesiones.set(s.id, s);
  }

  eliminar(id: string): void {
    this.sesiones.delete(id);
  }

  bytesTotales(): number {
    let total = 0;
    for (const s of this.sesiones.values()) total += s.bytes;
    return total;
  }

  admiteBytes(n: number): boolean {
    this.purgar();
    return this.bytesTotales() + n <= this.limites.max_bytes_totales;
  }

  get tamano(): number {
    return this.sesiones.size;
  }
}
