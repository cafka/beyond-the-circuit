import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DatabaseSync,
  type SQLInputValue,
  type StatementResultingChanges,
  type StatementSync,
} from "node:sqlite";
import type {
  SqliteConnectionPort,
  SqliteExecutorPort,
  SqliteParameters,
  SqliteRow,
  SqliteRunResult,
  SqliteStatementPort,
  SqliteTransactionMode,
} from "../../ports";

export const DEFAULT_CATALOG_BUSY_TIMEOUT_MS = 5_000;

export interface OpenCatalogDatabaseOptions {
  readonly filename: string;
  readonly busyTimeoutMs?: number;
}

export interface TemporaryCatalogDatabase {
  readonly connection: SqliteConnectionPort;
  readonly filename: string;
  close(): void;
}

function validateBusyTimeout(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > 2_147_483_647) {
    throw new RangeError("SQLite busyTimeoutMs must be an integer from 0 through 2147483647");
  }
  return value;
}

function validateTemporaryPrefix(prefix: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(prefix)) {
    throw new RangeError("Temporary database prefixes may contain only letters, numbers, underscores, and hyphens");
  }
}

function isNamedParameters(parameters: SqliteParameters): parameters is Readonly<Record<string, SQLInputValue>> {
  return !Array.isArray(parameters);
}

class NodeSqliteStatement implements SqliteStatementPort {
  constructor(private readonly statement: StatementSync) {}

  run(parameters: SqliteParameters = []): SqliteRunResult {
    const result: StatementResultingChanges = isNamedParameters(parameters)
      ? this.statement.run(parameters)
      : this.statement.run(...parameters);
    return { changes: result.changes, lastInsertRowid: result.lastInsertRowid };
  }

  get(parameters: SqliteParameters = []): SqliteRow | undefined {
    const row = isNamedParameters(parameters)
      ? this.statement.get(parameters)
      : this.statement.get(...parameters);
    return row as SqliteRow | undefined;
  }

  all(parameters: SqliteParameters = []): SqliteRow[] {
    const rows = isNamedParameters(parameters)
      ? this.statement.all(parameters)
      : this.statement.all(...parameters);
    return rows as SqliteRow[];
  }
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (typeof value === "object" || typeof value === "function")
    && value !== null
    && "then" in value
    && typeof (value as { then?: unknown }).then === "function";
}

export class NodeSqliteConnection implements SqliteConnectionPort {
  private closed = false;
  private transactionActive = false;

  constructor(
    private readonly database: DatabaseSync,
    readonly filename: string,
  ) {}

  get inTransaction(): boolean {
    return this.transactionActive;
  }

  exec(sql: string): void {
    this.assertOpen();
    this.database.exec(sql);
  }

  prepare(sql: string): SqliteStatementPort {
    this.assertOpen();
    return new NodeSqliteStatement(this.database.prepare(sql));
  }

  transaction<T>(mode: SqliteTransactionMode, action: (transaction: SqliteExecutorPort) => T): T {
    this.assertOpen();
    if (this.transactionActive) {
      throw new Error("Nested SQLite transactions are not supported; pass the existing transaction context instead");
    }

    this.database.exec(`BEGIN ${mode.toUpperCase()}`);
    this.transactionActive = true;
    try {
      const result = action(this);
      if (isPromiseLike(result)) {
        throw new TypeError("SQLite transaction callbacks must be synchronous");
      }
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.database.exec("ROLLBACK");
      } catch {
        // Preserve the original failure. SQLite may already have rolled back a failed transaction.
      }
      throw error;
    } finally {
      this.transactionActive = false;
    }
  }

  close(): void {
    if (this.closed) return;
    if (this.transactionActive) {
      throw new Error("Cannot close a SQLite connection with an active transaction");
    }
    this.database.close();
    this.closed = true;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("SQLite connection is closed");
  }
}

/** Opens a file-backed catalog database with the mandatory connection policy. */
export function openCatalogDatabase(options: OpenCatalogDatabaseOptions): SqliteConnectionPort {
  if (options.filename.length === 0) throw new RangeError("SQLite filename cannot be empty");
  const busyTimeoutMs = validateBusyTimeout(options.busyTimeoutMs ?? DEFAULT_CATALOG_BUSY_TIMEOUT_MS);
  const database = new DatabaseSync(options.filename);

  try {
    database.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    database.exec("PRAGMA foreign_keys = ON");
    const journal = database.prepare("PRAGMA journal_mode = WAL").get() as { journal_mode?: unknown } | undefined;
    const foreignKeys = database.prepare("PRAGMA foreign_keys").get() as { foreign_keys?: unknown } | undefined;
    const timeout = database.prepare("PRAGMA busy_timeout").get() as { timeout?: unknown } | undefined;

    if (journal?.journal_mode !== "wal") throw new Error("Catalog database could not enable WAL journal mode");
    if (foreignKeys?.foreign_keys !== 1) throw new Error("Catalog database could not enable foreign key enforcement");
    if (timeout?.timeout !== busyTimeoutMs) throw new Error("Catalog database could not apply the configured busy timeout");

    return new NodeSqliteConnection(database, options.filename);
  } catch (error) {
    database.close();
    throw error;
  }
}

/** Creates an isolated file-backed database. Closing it removes its database and WAL sidecars. */
export function createTemporaryCatalogDatabase(options: {
  readonly prefix?: string;
  readonly busyTimeoutMs?: number;
} = {}): TemporaryCatalogDatabase {
  const prefix = options.prefix ?? "btc-catalog-db";
  validateTemporaryPrefix(prefix);
  const directory = mkdtempSync(join(tmpdir(), `${prefix}-`));
  const filename = join(directory, "catalog.sqlite");

  try {
    const connection = openCatalogDatabase({
      filename,
      ...(options.busyTimeoutMs === undefined ? {} : { busyTimeoutMs: options.busyTimeoutMs }),
    });
    let closed = false;
    return {
      connection,
      filename,
      close(): void {
        if (closed) return;
        connection.close();
        rmSync(directory, { recursive: true, force: true });
        closed = true;
      },
    };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}
