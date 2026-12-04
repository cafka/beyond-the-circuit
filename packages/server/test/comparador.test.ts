import { describe, expect, it } from "vitest";
import fc from "fast-check";
import type { ObservacionRegistrada } from "@btc/shared";
import { comparar, type FalloProveedor } from "../src/comparador/comparador";
import { compararValores } from "../src/comparador/normalizar";
import { A, B, configPrueba, obs, placa, reg } from "./helpers";

const cfg = configPrueba().comparacion;
const cmp = (observaciones: ObservacionRegistrada[], fallos: FalloProveedor[] = []) =>
  comparar({ observaciones, fallos, modelos: [A, B], config: cfg });

describe("comparación de valores (§6.2)", () => {
  it("diferencias superficiales son `igual`", () => {
    expect(compararValores("Placa Demo X1", "placa-demo-x1")).toBe("igual");
    expect(compararValores("Módulo Ñ", "modulo n")).toBe("igual");
    expect(compararValores("RP 2040", "rp2040")).toBe("igual");
  });

  it("preserva números y sufijos: falsa equivalencia `X` frente a `X Pro` no es `igual`", () => {
    expect(compararValores("Placa Demo X1", "Placa Demo X1 Pro")).toBe("posible_equivalencia");
    expect(compararValores("Placa 4", "Placa 5")).toBe("distinto");
    expect(compararValores("Placa Mini", "Placa Max")).toBe("distinto");
    expect(compararValores("Placa B", "Placa B+")).not.toBe("igual");
  });

  it("mismo conjunto de términos en otro orden es posible equivalencia, no igualdad", () => {
    expect(compararValores("Demo Board X1", "X1 Demo Board")).toBe("posible_equivalencia");
  });
});

describe("comparador: estados y hallazgos (tarea 4)", () => {
  it("coincidencia de modelos: candidata_consistente, aunque SKU y revisión sean null", () => {
    const r = cmp([reg("i1", A, placa()), reg("i1", B, placa())]);
    expect(r.estado).toBe("candidata_consistente");
    expect(r.identidad?.modelo_comercial).toBe("Placa Demo X1");
    expect(r.datos_pendientes).toEqual(expect.arrayContaining(["sku", "revision_hardware"]));
    expect(r.contradicciones).toHaveLength(0);
  });

  it("dato desconocido en un modelo y conocido en otro no es contradicción", () => {
    const r = cmp([reg("i1", A, placa({ sku: "DX1-001" })), reg("i1", B, placa())]);
    expect(r.contradicciones).toHaveLength(0);
    expect(r.hallazgos).toContainEqual(expect.objectContaining({ tipo: "complemento", atributo: "sku" }));
    expect(r.identidad?.sku).toBe("DX1-001");
    expect(r.estado).toBe("candidata_consistente");
  });

  it("diferencia superficial de redacción no es contradicción", () => {
    const r = cmp([reg("i1", A, placa()), reg("i1", B, placa({ modelo_comercial: "PLACA-DEMO-X1", fabricante: "ejemplo labs" }))]);
    expect(r.contradicciones).toHaveLength(0);
    expect(r.estado).toBe("candidata_consistente");
  });

  it("falsa equivalencia de nombres: posible equivalencia, provisional, nunca candidata_consistente", () => {
    const r = cmp([reg("i1", A, placa()), reg("i1", B, placa({ modelo_comercial: "Placa Demo X1 Pro" }))]);
    expect(r.estado).toBe("provisional");
    expect(r.hallazgos).toContainEqual(expect.objectContaining({ tipo: "equivalencia_no_demostrada", atributo: "modelo_comercial" }));
    expect(r.contradicciones).toHaveLength(0);
    expect(r.identidad?.modelo_comercial).toBeNull();
    // ambos valores se conservan, sin perder el sufijo
    const valores = r.hallazgos.find((h) => h.atributo === "modelo_comercial")!.valores.map((v) => v.valor);
    expect(valores).toEqual(expect.arrayContaining(["Placa Demo X1", "Placa Demo X1 Pro"]));
  });

  it("contradicción entre variantes: conflicto de identidad y ambigua", () => {
    const r = cmp([reg("i1", A, placa({ variante_fisica: "con pines" })), reg("i1", B, placa({ variante_fisica: "sin conectores" }))]);
    expect(r.estado).toBe("ambigua");
    expect(r.contradicciones).toContainEqual(expect.objectContaining({ atributo: "variante_fisica", tipo: "entre_modelos", nivel: "identidad" }));
    expect(r.conflicto_identidad).toBe(true);
    expect(r.candidatos).toHaveLength(2);
  });

  it("modelo comercial igual con SKU en conflicto: el conflicto queda registrado y el estado es provisional", () => {
    const r = cmp([reg("i1", A, placa({ sku: "DX1-001" })), reg("i1", B, placa({ sku: "DX1-777" }))]);
    expect(r.estado).toBe("provisional");
    expect(r.contradicciones).toContainEqual(expect.objectContaining({ atributo: "sku", nivel: "refinamiento" }));
    expect(r.identidad?.sku).toBeNull();
  });

  it("discrepancia irrelevante (accesorios) es solo advertencia", () => {
    const r = cmp([reg("i1", A, placa({ accesorios_visibles: ["disipador"] })), reg("i1", B, placa())]);
    expect(r.estado).toBe("candidata_consistente");
    expect(r.hallazgos).toContainEqual(expect.objectContaining({ tipo: "advertencia", atributo: "accesorios_visibles" }));
    expect(r.conflicto_identidad).toBe(false);
  });

  it("ausencia de placa: ambos modelos válidos informan false", () => {
    const r = cmp([reg("i1", A, obs({ presencia_de_placa: false })), reg("i1", B, obs({ presencia_de_placa: false }))]);
    expect(r.estado).toBe("sin_placa");
    expect(r.identidad).toBeNull();
  });

  it("presencia desconocida: null, conflicto o un solo modelo que informa false", () => {
    expect(cmp([reg("i1", A, obs({ presencia_de_placa: null })), reg("i1", B, obs({ presencia_de_placa: null }))]).estado).toBe("presencia_indeterminada");
    const conflicto = cmp([reg("i1", A, placa()), reg("i1", B, obs({ presencia_de_placa: false }))]);
    expect(conflicto.estado).toBe("presencia_indeterminada");
    expect(conflicto.identidad).toBeNull();
    expect(conflicto.contradicciones).toContainEqual(expect.objectContaining({ atributo: "presencia_de_placa", nivel: "presencia" }));
    expect(cmp([reg("i1", A, obs({ presencia_de_placa: false }))], [{ imagen_id: "i1", modelo: B }]).estado).toBe("presencia_indeterminada");
  });

  it("fallo de proveedor no equivale a ausencia: si el otro ve placa y aporta candidato, provisional", () => {
    const r = cmp([reg("i1", B, placa())], [{ imagen_id: "i1", modelo: A }]);
    expect(r.estado).toBe("provisional");
    expect(r.identidad?.modelo_comercial).toBe("Placa Demo X1");
  });

  it("fallo de proveedor sin candidato razonable: no se genera identidad provisional", () => {
    const r = cmp([reg("i1", B, obs())], [{ imagen_id: "i1", modelo: A }]);
    expect(r.estado).toBe("placa_desconocida");
    expect(r.identidad).toBeNull();
  });

  it("placa visible sin candidato razonable: placa_desconocida y se pide la serigrafía", () => {
    const r = cmp([reg("i1", A, obs({ fabricante: "Ejemplo Labs" })), reg("i1", B, obs())]);
    expect(r.estado).toBe("placa_desconocida");
    expect(r.evidencia_solicitada?.codigo).toBe("serigrafia_modelo_fabricante");
  });

  it("imagen con disipador: zonas ocultas como dudosas y advertencias conservadas, sin inventar datos", () => {
    const o = placa({
      accesorios_visibles: ["disipador"],
      componentes_dudosos: ["chip bajo el disipador"],
      advertencias_imagen: [{ tipo: "obstruccion", descripcion: "disipador sobre el SoC" }],
    });
    const r = cmp([reg("i1", A, o), reg("i1", B, o)]);
    expect(r.estado).toBe("candidata_consistente");
    expect(r.advertencias_imagen).toHaveLength(2);
    expect(r.identidad?.sku).toBeNull();
    expect(r.identidad?.revision_hardware).toBeNull();
  });

  it("modelos casi idénticos (difieren en un número) son conflicto de identidad", () => {
    const r = cmp([reg("i1", A, placa({ modelo_comercial: "Placa Demo X1" })), reg("i1", B, placa({ modelo_comercial: "Placa Demo X2" }))]);
    expect(r.estado).toBe("ambigua");
    expect(r.candidatos.map((c) => c.atributos.modelo_comercial).sort()).toEqual(["Placa Demo X1", "Placa Demo X2"]);
  });

  it("foto adicional que contradice la anterior: contradicción entre imágenes con procedencia", () => {
    const r = cmp([
      reg("i1", A, placa(), 1),
      reg("i1", B, placa(), 1),
      reg("i2", A, placa({ modelo_comercial: "Placa Demo X2" }), 2),
      reg("i2", B, placa({ modelo_comercial: "Placa Demo X2" }), 2),
    ]);
    expect(r.estado).toBe("ambigua");
    const c = r.contradicciones.find((x) => x.atributo === "modelo_comercial")!;
    expect(c.tipo).toBe("entre_imagenes");
    expect(new Set(c.valores.map((v) => `${v.imagen_id}:${v.modelo}:${v.ronda}`)).size).toBe(4);
  });

  it("dudas declaradas sobre un atributo de identidad impiden candidata_consistente", () => {
    const r = cmp([reg("i1", A, placa({ datos_dudosos: [{ atributo: "modelo_comercial", descripcion: "serigrafía parcial" }] })), reg("i1", B, placa())]);
    expect(r.estado).toBe("provisional");
  });

  it("modelo comercial aportado por un solo modelo: provisional", () => {
    const r = cmp([reg("i1", A, placa()), reg("i1", B, obs({ fabricante: "Ejemplo Labs" }))]);
    expect(r.estado).toBe("provisional");
  });

  it("la evidencia es siempre afirmada por el modelo, nunca verificada", () => {
    const r = cmp([reg("i1", A, placa({ evidencia_visual: [{ rasgo: "texto", ubicacion: null }] })), reg("i1", B, placa())]);
    expect(r.evidencias.every((e) => e.origen === "afirmada_por_modelo")).toBe(true);
    expect(r.candidatos.every((c) => c.origen === "afirmada_por_modelo")).toBe(true);
  });
});

describe("comparador: refinamiento a partir de pruebas reales", () => {
  it("la diferencia de familia es de clasificación: hallazgo, no contradicción, y no impide candidata_consistente", () => {
    const r = cmp([reg("i1", A, placa({ familia: "Dev Board" })), reg("i1", B, placa({ familia: "Coral" }))]);
    expect(r.contradicciones).toHaveLength(0);
    expect(r.hallazgos).toContainEqual(expect.objectContaining({ tipo: "diferencia_de_clasificacion", atributo: "familia" }));
    expect(r.conflicto_identidad).toBe(false);
    expect(r.estado).toBe("candidata_consistente");
  });

  it("el atributo de clasificación se configura: sin «familia» en la lista, la diferencia vuelve a ser contradicción", () => {
    const r = comparar({
      observaciones: [reg("i1", A, placa({ familia: "Dev Board" })), reg("i1", B, placa({ familia: "Coral" }))],
      fallos: [],
      modelos: [A, B],
      config: { ...cfg, atributos_clasificacion: [] },
    });
    expect(r.contradicciones).toContainEqual(expect.objectContaining({ atributo: "familia" }));
  });

  it("un candidato razonable frente a un modelo que no puede identificar: no hay conflicto arbitrable", () => {
    const r = cmp([reg("i1", A, placa()), reg("i1", B, obs({ fabricante: "Ejemplo Labs" }))]);
    expect(r.conflicto_identidad).toBe(false);
    expect(r.estado).toBe("provisional");
  });

  it("dos propuestas contradictorias sobre la misma foto: conflicto arbitrable con exactamente dos candidatos", () => {
    const r = cmp([reg("i1", A, placa()), reg("i1", B, placa({ modelo_comercial: "Placa Demo X2" }))]);
    expect(r.conflicto_identidad).toBe(true);
    expect(r.candidatos).toHaveLength(2);
    expect(r.imagenes_conflicto).toEqual(["i1"]);
    expect(r.posible_cambio_de_placa).toBe(false);
  });

  it("tres propuestas distintas: no es arbitrable", () => {
    const r = cmp([
      reg("i1", A, placa()),
      reg("i1", B, placa({ modelo_comercial: "Placa Demo X2" })),
      reg("i2", A, placa({ modelo_comercial: "Placa Demo X3" }), 2),
    ]);
    expect(r.conflicto_identidad).toBe(false);
  });

  it("fotos con identidades distintas: posible cambio de placa, no un conflicto entre modelos", () => {
    const r = cmp([
      reg("i1", A, placa(), 1),
      reg("i1", B, placa(), 1),
      reg("i2", A, placa({ modelo_comercial: "Placa Demo X2" }), 2),
      reg("i2", B, placa({ modelo_comercial: "Placa Demo X2" }), 2),
    ]);
    expect(r.posible_cambio_de_placa).toBe(true);
    expect(r.conflicto_identidad).toBe(false);
    expect(r.evidencia_solicitada).toBeNull();
    expect(r.estado).toBe("ambigua");
  });

  it("evidencias iguales de ambos modelos se agrupan con las dos procedencias", () => {
    const e = { rasgo: "Serigrafía «DEMO»", ubicacion: "borde" };
    const r = cmp([reg("i1", A, placa({ evidencia_visual: [e] })), reg("i1", B, placa({ evidencia_visual: [e, { rasgo: "USB-C", ubicacion: null }] }))]);
    expect(r.evidencias).toHaveLength(2);
    const g = r.evidencias.find((x) => x.rasgo === e.rasgo)!;
    expect(g.procedencias).toEqual(expect.arrayContaining([{ modelo: A, imagen_id: "i1" }, { modelo: B, imagen_id: "i1" }]));
    expect(g.procedencias).toHaveLength(2);
    expect(r.evidencias.find((x) => x.rasgo === "USB-C")!.procedencias).toEqual([{ modelo: B, imagen_id: "i1" }]);
  });

  it("los accesorios añadidos se separan de las evidencias y componentes de la placa, con su procedencia", () => {
    const r = cmp([reg("i1", A, placa({ accesorios_visibles: ["disipador", "ventilador"] })), reg("i1", B, placa({ accesorios_visibles: ["Disipador"] }))]);
    expect(r.evidencias.every((e) => !/disipador|ventilador/i.test(e.rasgo))).toBe(true);
    const d = r.accesorios.find((a) => /disipador/i.test(a.nombre))!;
    expect(d.procedencias).toHaveLength(2);
    expect(r.accesorios.find((a) => /ventilador/i.test(a.nombre))!.procedencias).toHaveLength(1);
  });
});

describe("comparador: propiedades (tarea 4.5)", () => {
  const nombre = fc.constantFrom("Placa Demo X1", "Placa Demo X2", "placa-demo-x1", "Placa Demo X1 Pro", null);
  const variante = fc.constantFrom("con pines", "sin pines", null);
  const sku = fc.constantFrom("DX1-001", "DX1-002", null);
  const presencia = fc.constantFrom(true, true, true, false, null);
  const observacion = fc.record({ n: nombre, v: variante, s: sku, p: presencia }).map(({ n, v, s, p }) =>
    obs({ presencia_de_placa: p, fabricante: n ? "Ejemplo Labs" : null, modelo_comercial: n, variante_fisica: v, sku: s }),
  );
  const conjunto = fc
    .array(fc.tuple(fc.constantFrom("i1", "i2", "i3"), fc.constantFrom(A, B), observacion), { minLength: 1, maxLength: 6 })
    .map((xs) => {
      const vistos = new Set<string>();
      return xs
        .filter(([img, m]) => (vistos.has(img + m) ? false : (vistos.add(img + m), true)))
        .map(([img, m, o]) => reg(img, m, o, Number(img.slice(1))));
    });

  it("es determinista", () => {
    fc.assert(
      fc.property(conjunto, (os) => {
        expect(cmp(os)).toEqual(cmp(os));
      }),
    );
  });

  it("no depende del orden de modelos ni de imágenes", () => {
    fc.assert(
      fc.property(conjunto, fc.infiniteStream(fc.nat()), (os, aleatorio) => {
        const permutado = [...os].map((o) => [o, aleatorio.next().value as number] as const).sort((a, b) => a[1] - b[1]).map(([o]) => o);
        expect(cmp(permutado)).toEqual(cmp(os));
      }),
    );
  });

  it("nunca asigna identidad provisional ni consistente sin candidato", () => {
    fc.assert(
      fc.property(conjunto, (os) => {
        const r = cmp(os);
        if (r.estado === "provisional" || r.estado === "candidata_consistente") expect(r.candidatos.length).toBeGreaterThan(0);
        if (r.estado === "candidata_consistente") expect(r.contradicciones.filter((c) => c.nivel !== "otro")).toHaveLength(0);
      }),
    );
  });
});

describe("comparador: modelo con y sin prefijo de fabricante", () => {
  it("«Ejemplo Labs Placa Demo X1» y «Placa Demo X1» son el mismo candidato; se muestra la forma completa", () => {
    const r = cmp([
      reg("i1", A, placa({ modelo_comercial: "Ejemplo Labs Placa Demo X1" })),
      reg("i1", B, placa({ modelo_comercial: "Placa Demo X1" })),
    ]);
    expect(r.estado).toBe("candidata_consistente");
    expect(r.contradicciones).toHaveLength(0);
    expect(r.candidatos).toHaveLength(1);
    expect(r.identidad?.modelo_comercial).toBe("Ejemplo Labs Placa Demo X1");
  });

  it("reconoce el alias de publicador aunque un modelo no informe fabricante", () => {
    const r = comparar({
      observaciones: [
        reg("i1", A, placa({ fabricante: null, modelo_comercial: "Acme Corp Placa 1" })),
        reg("i1", B, placa({ fabricante: null, modelo_comercial: "Placa 1" })),
      ],
      fallos: [],
      modelos: [A, B],
      config: cfg,
      fabricantesConocidos: ["Acme Corp"],
    });
    expect(r.candidatos).toHaveLength(1);
    expect(r.contradicciones).toHaveLength(0);
  });

  it("revisión o variante distinta sigue siendo contradicción de identidad", () => {
    for (const [a, b] of [
      ["Ejemplo Labs Placa Demo R3", "Placa Demo R4"],
      ["Ejemplo Labs Placa Demo R3 SMD", "Placa Demo R3 DIP"],
    ] as const) {
      const r = cmp([reg("i1", A, placa({ modelo_comercial: a })), reg("i1", B, placa({ modelo_comercial: b }))]);
      expect(r.estado).toBe("ambigua");
      expect(r.contradicciones).toContainEqual(expect.objectContaining({ atributo: "modelo_comercial", nivel: "identidad" }));
    }
  });
});
