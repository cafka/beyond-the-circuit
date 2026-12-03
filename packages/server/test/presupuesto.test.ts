import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RealCallsPolicy } from "../src/config";
import { BudgetGuard, CuentaIdentificacion } from "../src/presupuesto/budgetGuard";
import { inicializarLedger, LedgerReal, type OpcionesLedger } from "../src/presupuesto/ledgerReal";

let dir: string;
let ruta: string;
const politica = (c: Partial<RealCallsPolicy> = {}): RealCallsPolicy => ({
  enabled: true,
  approval_id: "aut-2026-12-02",
  max_budget_usd: 0.05,
  max_calls: 5,
  ledger_path: ruta,
  ...c,
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "btc-ledger-"));
  ruta = join(dir, "ledger.jsonl");
});
const abiertos: LedgerReal[] = [];
const abrir = (pol: RealCallsPolicy, opc: OpcionesLedger = {}): LedgerReal => {
  const l = new LedgerReal(ruta, pol, undefined, { liberarAlSalir: false, ...opc });
  abiertos.push(l);
  return l;
};
const cerrarTodos = () => {
  for (const l of abiertos.splice(0)) l.cerrar();
};
afterEach(() => {
  cerrarTodos();
  rmSync(dir, { recursive: true, force: true });
});

describe("BudgetGuard por identificación (tarea 5)", () => {
  it("rechaza cuando el estimado supera el presupuesto restante", () => {
    const g = new BudgetGuard(null);
    const c = new CuentaIdentificacion(0.01, 10);
    expect(g.reservar(c, [{ modelo: "m", usd: 0.006 }]).ok).toBe(true);
    expect(g.reservar(c, [{ modelo: "m", usd: 0.006 }])).toEqual({ ok: false, motivo: "presupuesto_identificacion" });
  });

  it("controla el número máximo de inferencias", () => {
    const g = new BudgetGuard(null);
    const c = new CuentaIdentificacion(10, 2);
    expect(g.reservar(c, [{ modelo: "a", usd: 0 }, { modelo: "b", usd: 0 }]).ok).toBe(true);
    expect(g.reservar(c, [{ modelo: "a", usd: 0 }]).ok).toBe(false);
  });

  it("el lote paralelo se reserva todo o nada", () => {
    const g = new BudgetGuard(null);
    const c = new CuentaIdentificacion(0.01, 10);
    expect(g.reservar(c, [{ modelo: "a", usd: 0.006 }, { modelo: "b", usd: 0.006 }]).ok).toBe(false);
    expect(c.comprometido_usd).toBe(0);
    expect(c.inferencias).toBe(0);
  });

  it("N reservas concurrentes nunca superan el presupuesto por identificación", async () => {
    const g = new BudgetGuard(null);
    const c = new CuentaIdentificacion(0.05, 1000);
    const intentos = await Promise.all(
      Array.from({ length: 40 }, async () => {
        await Promise.resolve();
        return g.reservar(c, [{ modelo: "m", usd: 0.004 }]);
      }),
    );
    expect(intentos.filter((r) => r.ok)).toHaveLength(12);
    expect(c.comprometido_usd).toBeLessThanOrEqual(0.05 + 1e-12);
  });

  it("liquidación: éxito con usage carga el costo real; error o cancelación conservan el estimado; rechazo previo libera", () => {
    const g = new BudgetGuard(null);
    const c = new CuentaIdentificacion(1, 10);
    const r = g.reservar(c, [{ modelo: "a", usd: 0.01 }, { modelo: "b", usd: 0.01 }, { modelo: "c", usd: 0.01 }, { modelo: "d", usd: 0.01 }]);
    if (!r.ok) throw new Error("reserva");
    const [r1, r2, r3, r4] = r.reservas;
    expect(g.liquidar(c, r1!, { tipo: "exito", costo_con_usage_usd: 0.002 })).toBe(0.002);
    expect(g.liquidar(c, r2!, { tipo: "tiempo_agotado" })).toBe(0.01);
    expect(g.liquidar(c, r3!, { tipo: "cancelada" })).toBe(0.01);
    expect(g.liquidar(c, r4!, { tipo: "rechazo_previo_confirmado" })).toBe(0);
    expect(c.comprometido_usd).toBeCloseTo(0.022, 12);
    expect(c.inferencias).toBe(3);
  });
});

describe("presupuesto global persistente (ajuste 1)", () => {
  it("sin diario, con diario ajeno o con la política deshabilitada, las llamadas reales quedan bloqueadas", () => {
    expect(abrir(politica()).estadoActual).toEqual({ fiable: false, motivo: "diario_inexistente" });
    inicializarLedger(ruta, politica());
    expect(abrir(politica({ max_budget_usd: 1 })).estadoActual).toMatchObject({ fiable: false, motivo: "diario_no_corresponde_a_la_autorizacion" });
    expect(abrir(politica({ approval_id: "otra" })).estadoActual).toMatchObject({ fiable: false });
    expect(abrir(politica({ enabled: false })).estadoActual).toMatchObject({ fiable: false, motivo: "politica_real_deshabilitada" });
    const g = new BudgetGuard(abrir(politica({ approval_id: "otra" })));
    expect(g.reservar(new CuentaIdentificacion(1, 10), [{ modelo: "m", usd: 0.001 }])).toEqual({ ok: false, motivo: "presupuesto_global" });
  });

  it("un reinicio del servidor NO restablece el saldo global", () => {
    inicializarLedger(ruta, politica());
    const l1 = abrir(politica());
    const g1 = new BudgetGuard(l1);
    const c1 = new CuentaIdentificacion(1, 100);
    const r = g1.reservar(c1, [{ modelo: "m", usd: 0.02 }, { modelo: "m", usd: 0.02 }]);
    if (!r.ok) throw new Error("reserva");
    g1.liquidar(c1, r.reservas[0]!, { tipo: "exito", costo_con_usage_usd: 0.01 });
    g1.liquidar(c1, r.reservas[1]!, { tipo: "exito", costo_con_usage_usd: 0.015 });

    // «Reinicio»: nueva instancia sobre el mismo archivo.
    cerrarTodos();
    const l2 = abrir(politica());
    expect(l2.estadoActual).toEqual({ fiable: true, gastado_usd: expect.closeTo(0.025, 12), intentadas: 2, facturadas: 2, reservas_abiertas: 0 });
    expect(l2.disponible()).toEqual({ usd: expect.closeTo(0.025, 12), llamadas: 3 });
    const g2 = new BudgetGuard(l2);
    expect(g2.reservar(new CuentaIdentificacion(1, 100), [{ modelo: "m", usd: 0.03 }]).ok).toBe(false);
  });

  it("distingue solicitudes intentadas de facturadas: un rechazo previo confirmado libera el cupo de llamadas", () => {
    inicializarLedger(ruta, politica({ max_calls: 3, max_budget_usd: 10 }));
    const l = abrir(politica({ max_calls: 3, max_budget_usd: 10 }));
    const g = new BudgetGuard(l);
    const c = new CuentaIdentificacion(10, 100);
    const r = g.reservar(c, [{ modelo: "a", usd: 0.01 }, { modelo: "b", usd: 0.01 }]);
    if (!r.ok) throw new Error("reserva");
    g.liquidar(c, r.reservas[0]!, { tipo: "exito", costo_con_usage_usd: 0.005 });
    g.liquidar(c, r.reservas[1]!, { tipo: "rechazo_previo_confirmado" });
    expect(l.estadoActual).toMatchObject({ fiable: true, intentadas: 2, facturadas: 1 });
    // el límite de llamadas se aplica sobre las intentadas (3 - 2), no sobre las facturadas
    expect(l.disponible()).toEqual({ usd: expect.any(Number), llamadas: 1 });
  });

  it("al alcanzar max_calls intentadas (con liberadas) se rechaza una nueva reserva; facturadas se informa aparte", () => {
    inicializarLedger(ruta, politica({ max_calls: 2, max_budget_usd: 10 }));
    const l = abrir(politica({ max_calls: 2, max_budget_usd: 10 }));
    const g = new BudgetGuard(l);
    const c = new CuentaIdentificacion(10, 100);
    const r = g.reservar(c, [{ modelo: "a", usd: 0.01 }, { modelo: "b", usd: 0.01 }]);
    if (!r.ok) throw new Error("reserva");
    g.liquidar(c, r.reservas[0]!, { tipo: "rechazo_previo_confirmado" });
    g.liquidar(c, r.reservas[1]!, { tipo: "rechazo_previo_confirmado" });
    expect(l.estadoActual).toMatchObject({ fiable: true, intentadas: 2, facturadas: 0 });
    expect(l.disponible()).toMatchObject({ llamadas: 0 });
    expect(g.reservar(c, [{ modelo: "a", usd: 0.01 }]).ok).toBe(false);
  });

  it("una reserva sin liquidar (caída durante la llamada) cuenta como gastada tras el reinicio", () => {
    inicializarLedger(ruta, politica());
    const g = new BudgetGuard(abrir(politica()));
    expect(g.reservar(new CuentaIdentificacion(1, 100), [{ modelo: "m", usd: 0.04 }]).ok).toBe(true);
    // el proceso «cae» aquí: no hay cargo ni liberación
    cerrarTodos();
    const l2 = abrir(politica());
    expect(l2.estadoActual).toMatchObject({ fiable: true, gastado_usd: 0.04, reservas_abiertas: 1 });
    expect(new BudgetGuard(l2).reservar(new CuentaIdentificacion(1, 100), [{ modelo: "m", usd: 0.02 }]).ok).toBe(false);
  });

  it("controla el número máximo de llamadas globales también tras reiniciar", () => {
    inicializarLedger(ruta, politica({ max_calls: 3, max_budget_usd: 10 }));
    const g = new BudgetGuard(abrir(politica({ max_calls: 3, max_budget_usd: 10 })));
    expect(g.reservar(new CuentaIdentificacion(10, 100), [{ modelo: "a", usd: 0 }, { modelo: "b", usd: 0 }]).ok).toBe(true);
    cerrarTodos();
    const g2 = new BudgetGuard(abrir(politica({ max_calls: 3, max_budget_usd: 10 })));
    expect(g2.reservar(new CuentaIdentificacion(10, 100), [{ modelo: "a", usd: 0 }, { modelo: "b", usd: 0 }]).ok).toBe(false);
    expect(g2.reservar(new CuentaIdentificacion(10, 100), [{ modelo: "a", usd: 0 }]).ok).toBe(true);
    expect(g2.reservar(new CuentaIdentificacion(10, 100), [{ modelo: "a", usd: 0 }]).ok).toBe(false);
  });

  it("un diario alterado, truncado o con una línea eliminada bloquea las llamadas reales", () => {
    inicializarLedger(ruta, politica());
    const g = new BudgetGuard(abrir(politica()));
    const c = new CuentaIdentificacion(1, 100);
    g.reservar(c, [{ modelo: "m", usd: 0.01 }]);
    g.reservar(c, [{ modelo: "m", usd: 0.01 }]);
    cerrarTodos();
    const original = readFileSync(ruta, "utf8");
    const lineas = original.trimEnd().split("\n");

    // alteración: se rebaja el importe de una reserva
    writeFileSync(ruta, original.replace('"usd":0.01', '"usd":0.0'));
    expect(abrir(politica()).estadoActual.fiable).toBe(false);

    // línea eliminada
    writeFileSync(ruta, [lineas[0], lineas[2]].join("\n") + "\n");
    expect(abrir(politica()).estadoActual).toMatchObject({ fiable: false, motivo: expect.stringMatching(/cadena_rota/) });

    // escritura truncada
    writeFileSync(ruta, original.slice(0, -10));
    expect(abrir(politica()).estadoActual).toMatchObject({ fiable: false });

    // JSON corrupto añadido
    writeFileSync(ruta, original);
    appendFileSync(ruta, "{no es json\n");
    expect(abrir(politica()).estadoActual).toMatchObject({ fiable: false, motivo: expect.stringMatching(/corrupto/) });
  });

  it("no se puede reinicializar un diario existente para recuperar saldo", () => {
    inicializarLedger(ruta, politica());
    expect(() => inicializarLedger(ruta, politica())).toThrow(/ya existe/);
  });

  it("reservas concurrentes contra el presupuesto global nunca lo superan", async () => {
    inicializarLedger(ruta, politica({ max_budget_usd: 0.05, max_calls: 1000 }));
    const g = new BudgetGuard(abrir(politica({ max_budget_usd: 0.05, max_calls: 1000 })));
    // varias identificaciones simultáneas, cada una con presupuesto propio holgado
    const res = await Promise.all(
      Array.from({ length: 30 }, async (_, i) => {
        await new Promise((r) => setTimeout(r, i % 3));
        return g.reservar(new CuentaIdentificacion(1, 10), [{ modelo: "m", usd: 0.004 }]);
      }),
    );
    expect(res.filter((r) => r.ok)).toHaveLength(12);
    cerrarTodos();
    const recuperado = abrir(politica({ max_budget_usd: 0.05, max_calls: 1000 }));
    expect(recuperado.estadoActual).toMatchObject({ fiable: true, intentadas: 12, facturadas: 12 });
    if (recuperado.estadoActual.fiable) expect(recuperado.estadoActual.gastado_usd).toBeLessThanOrEqual(0.05 + 1e-12);
  });

  it("bloqueo exclusivo: la segunda instancia recibe diario_en_uso y no reserva; tras cerrar() la primera, otra puede reservar", () => {
    inicializarLedger(ruta, politica());
    const l1 = abrir(politica(), { proposito: "experimento" });
    expect(l1.estadoActual.fiable).toBe(true);
    expect(JSON.parse(readFileSync(`${ruta}.lock`, "utf8"))).toMatchObject({ pid: process.pid, proposito: "experimento" });
    const l2 = abrir(politica());
    expect(l2.estadoActual).toEqual({ fiable: false, motivo: "diario_en_uso" });
    expect(l2.reservar([{ id: "x", usd: 0.001 }])).toBe(false);
    l2.cerrar(); // no es dueña: no debe borrar el bloqueo de l1
    expect(existsSync(`${ruta}.lock`)).toBe(true);
    l1.cerrar();
    expect(existsSync(`${ruta}.lock`)).toBe(false);
    const l3 = abrir(politica());
    expect(l3.bloqueoRecuperado).toBe(false);
    expect(l3.reservar([{ id: "y", usd: 0.001 }])).toBe(true);
  });

  it("recupera un bloqueo abandonado (pid inexistente o archivo corrupto)", () => {
    inicializarLedger(ruta, politica());
    let muerto = 999999;
    const vivo = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (e) {
        return (e as NodeJS.ErrnoException).code === "EPERM";
      }
    };
    while (vivo(muerto)) muerto += 1;
    writeFileSync(`${ruta}.lock`, JSON.stringify({ pid: muerto, proposito: "servidor", fecha: "2026-01-01T00:00:00.000Z" }));
    const l1 = abrir(politica());
    expect(l1.bloqueoRecuperado).toBe(true);
    expect(l1.estadoActual.fiable).toBe(true);
    expect(JSON.parse(readFileSync(`${ruta}.lock`, "utf8")).pid).toBe(process.pid);
    l1.cerrar();

    writeFileSync(`${ruta}.lock`, "{no es json");
    const l2 = abrir(politica());
    expect(l2.bloqueoRecuperado).toBe(true);
    expect(l2.estadoActual.fiable).toBe(true);
  });

  it("un diario existente (init + reservas + cargos + liberaciones) se lee igual: sin reescritura y solo con el .lock como archivo auxiliar", () => {
    inicializarLedger(ruta, politica({ max_calls: 10, max_budget_usd: 1 }));
    const g = new BudgetGuard(abrir(politica({ max_calls: 10, max_budget_usd: 1 })));
    const c = new CuentaIdentificacion(1, 100);
    const r = g.reservar(c, [{ modelo: "a", usd: 0.02 }, { modelo: "b", usd: 0.02 }]);
    if (!r.ok) throw new Error("reserva");
    g.liquidar(c, r.reservas[0]!, { tipo: "exito", costo_con_usage_usd: 0.01 });
    g.liquidar(c, r.reservas[1]!, { tipo: "rechazo_previo_confirmado" });
    expect(g.reservar(c, [{ modelo: "a", usd: 0.03 }]).ok).toBe(true); // queda abierta
    cerrarTodos();
    expect(existsSync(`${ruta}.lock`)).toBe(false);

    const antes = readFileSync(ruta);
    const l = abrir(politica({ max_calls: 10, max_budget_usd: 1 }));
    expect(existsSync(`${ruta}.lock`)).toBe(true);
    expect(l.estadoActual).toEqual({ fiable: true, gastado_usd: expect.closeTo(0.04, 12), intentadas: 3, facturadas: 2, reservas_abiertas: 1 });
    expect(readFileSync(ruta).equals(antes)).toBe(true);
    cerrarTodos();
    expect(readFileSync(ruta).equals(antes)).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(["ledger.jsonl"]);
  });

  it("no toma bloqueo si el diario no existe o no es fiable", () => {
    expect(abrir(politica()).estadoActual).toMatchObject({ motivo: "diario_inexistente" });
    expect(existsSync(`${ruta}.lock`)).toBe(false);
    inicializarLedger(ruta, politica());
    expect(abrir(politica({ approval_id: "otra" })).estadoActual.fiable).toBe(false);
    expect(existsSync(`${ruta}.lock`)).toBe(false);
  });
});
