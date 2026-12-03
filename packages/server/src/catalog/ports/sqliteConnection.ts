export type SqliteBindable = string | number | bigint | null | Uint8Array;
export type SqliteNamedParameters = Readonly<Record<string, SqliteBindable>>;
export type SqliteParameters = readonly SqliteBindable[] | SqliteNamedParameters;
export type SqliteRow = Record<string, unknown>;

export interface SqliteRunResult {
  readonly changes: number | bigint;
  readonly lastInsertRowid: number | bigint;
}

export interface SqliteStatementPort {
  run(parameters?: SqliteParameters): SqliteRunResult;
  get(parameters?: SqliteParameters): SqliteRow | undefined;
  all(parameters?: SqliteParameters): SqliteRow[];
}

export interface SqliteExecutorPort {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementPort;
}

export type SqliteTransactionMode = "deferred" | "immediate" | "exclusive";

/** Internal structured-data connection boundary. Domain code never receives this port. */
export interface SqliteConnectionPort extends SqliteExecutorPort {
  readonly filename: string;
  readonly inTransaction: boolean;
  transaction<T>(mode: SqliteTransactionMode, action: (transaction: SqliteExecutorPort) => T): T;
  close(): void;
}
