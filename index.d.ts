/**
 * Executes a query using the chdb addon.
 * 
 * @param query The query string to execute.
 * @param format The format for the query result, default is "CSV".
 * @returns The query result as a string.
 */
export function query(query: string, format?: string): string;

/**
 * Executes a query with parameters using the chdb addon.
 * 
 * @param query The query string to execute.
 * @param binding arguments for parameters defined in the query.
 * @param format The format for the query result, default is "CSV".
 * @returns The query result as a string.
 */
export function queryBind(query:string, args: object, format?:string): string;

/**
 * Options for async queries.
 */
export interface QueryOptions {
  /** Output format (default "CSV"). */
  format?: string;
  /**
   * Abort the query. NOTE: single-shot queries cannot be truly interrupted —
   * aborting rejects early while the underlying computation finishes in the
   * background.
   */
  signal?: AbortSignal;
  /** Reject after this many milliseconds (same honest single-shot semantics). */
  timeout?: number;
}

/**
 * Result of an async query: raw bytes plus engine metrics, with lazy text/json
 * views over the same buffer.
 */
export interface ChdbResult {
  readonly elapsed: number;
  readonly rowsRead: number;
  readonly bytesRead: number;
  bytes(): Uint8Array;
  text(): string;
  json<T = unknown>(): T;
  /**
   * Parse the result as an Arrow Table (use with `{ format: 'arrow' }`).
   * Requires the optional `apache-arrow` peer dependency. Returns an
   * apache-arrow `Table` (typed as `unknown` to avoid a hard dependency).
   */
  toArrow(): unknown;
}

/**
 * Executes a query asynchronously (non-blocking; runs off the event loop).
 */
export function queryAsync(query: string, opts?: QueryOptions): Promise<ChdbResult>;

/**
 * Executes a parameterized query asynchronously (server-side binding).
 */
export function queryBindAsync(query: string, params: object, opts?: QueryOptions): Promise<ChdbResult>;

/**
 * Parameters for {@link insert} / {@link Session.insert}.
 */
export interface InsertParams {
  /** Target table (optionally db-qualified). */
  table: string;
  /** Rows: array of objects, or array of positional value arrays. */
  values: ReadonlyArray<Record<string, unknown> | ReadonlyArray<unknown>>;
  /** Explicit column list, or `{ except }` to exclude columns (positional rows). */
  columns?: ReadonlyArray<string> | { except: ReadonlyArray<string> };
}

/**
 * Summary returned by an insert.
 */
export interface InsertSummary {
  rowsWritten: number;
  bytesRead: number;
  elapsed: number;
}

/**
 * Raw insert formats (v1: text formats; the format name is whitelisted, never
 * passed through). TSV/TSVWithNames are aliases of TabSeparated*.
 */
export type RawInsertFormat =
  | 'JSONEachRow' | 'JSONCompactEachRow'
  | 'CSV' | 'CSVWithNames'
  | 'TSV' | 'TabSeparated' | 'TSVWithNames' | 'TabSeparatedWithNames';

/**
 * Stream-insert formats: line-delimited only. These formats escape raw
 * newlines inside values, so a raw '\n' is always a row boundary and every
 * re-chunked INSERT payload stays independently valid. CSV (raw newlines legal
 * inside quoted fields) and WithNames variants (header cannot repeat per
 * chunk) are excluded — use a single-shot Buffer insert for those.
 */
export type StreamInsertFormat = 'JSONEachRow' | 'JSONCompactEachRow' | 'TSV' | 'TabSeparated';

/**
 * Parameters for the raw passthrough insert: the payload stays bytes
 * (off the V8 heap for Buffer/Uint8Array), is handed to the native side
 * zero-copy, and the engine's multithreaded parser does all the parsing — JS
 * never builds an object tree from the payload.
 *
 * Contract: do NOT mutate the Buffer until the returned promise settles (same
 * contract as fs.write). A string payload is accepted as a small-payload
 * convenience only — it is already a V8 string, so prefer Buffers end to end.
 */
export interface RawInsertParams {
  /** Target table (optionally db-qualified). */
  table: string;
  /** Raw payload bytes in the declared format. */
  values: Buffer | Uint8Array | string;
  /** Payload format (required; whitelisted). */
  format: RawInsertFormat;
  /** Explicit column list: INSERT INTO t (a, b) FORMAT ... */
  columns?: ReadonlyArray<string>;
  /** Per-insert settings (e.g. input_format_skip_unknown_fields: 1). */
  settings?: Record<string, string | number | boolean>;
  /** Early-settle abort (the underlying write still completes; the payload stays pinned until it does). */
  signal?: AbortSignal;
  /** Early-settle timeout in ms (same honest single-shot semantics). */
  timeout?: number;
}

/**
 * Summary of a raw insert. Two ledgers by design:
 * - rowsWritten/bytesWritten — engine-side write progress (includes cascaded
 *   materialized-view writes, same semantics as HTTP X-ClickHouse-Summary).
 * - rowsSent/bytesSent — payload-side: non-empty payload lines (exact for
 *   line-delimited formats; undefined for the CSV family) and payload bytes.
 */
export interface RawInsertSummary {
  rowsWritten: number;
  bytesWritten: number;
  rowsSent?: number;
  bytesSent: number;
  elapsed: number;
}

/** Progress snapshot for streaming inserts (payload-side ledger). */
export interface InsertProgress {
  rowsSent: number;
  bytesSent: number;
  chunks: number;
}

/**
 * Parameters for the backpressured streaming insert. The source is consumed
 * pull-based: at most one bounded chunk is buffered and each chunk's INSERT is
 * awaited before the next pull, so a fast producer is throttled to the chDB
 * write rate (backpressure is flow-control, never an error). Failures surface
 * as typed errors that always settle the promise: source-error / stall /
 * backpressure-overflow / write-failure / row-too-large / abort — each
 * carrying a progress snapshot. Semantics are at-least-once: already-flushed
 * chunks are not rolled back.
 */
export interface StreamInsertParams {
  table: string;
  /** Byte stream: Node Readable or any AsyncIterable of Buffer/Uint8Array/string chunks. */
  values: NodeJS.ReadableStream | AsyncIterable<Buffer | Uint8Array | string>;
  format: StreamInsertFormat;
  columns?: ReadonlyArray<string>;
  settings?: Record<string, string | number | boolean>;
  /** Target chunk size (default 8 MiB). */
  maxChunkBytes?: number;
  /** Single-row ceiling; exceeded without a row boundary => row-too-large (default 64 MiB). */
  maxRowBytes?: number;
  /** Bounded-buffer ceiling for un-pausable Readables => backpressure-overflow (default 64 MiB). */
  maxBufferedBytes?: number;
  /** Producer idle deadline => ChdbTimeoutError{reason:'stall'}. Off by default. */
  stallTimeout?: number;
  /** Called after each flushed chunk. */
  onProgress?: (p: InsertProgress) => void;
  signal?: AbortSignal;
  /** Per-chunk timeout in ms. */
  timeout?: number;
}

/** Summary of a streaming insert (both ledgers accumulated across chunks). */
export interface StreamInsertSummary {
  rowsWritten: number;
  bytesWritten: number;
  rowsSent: number;
  bytesSent: number;
  chunks: number;
  elapsed: number;
}

/**
 * Inserts rows via an inline multi-row INSERT (default connection). Async; never
 * reads stdin.
 */
export function insert(params: InsertParams): Promise<InsertSummary>;
/** raw passthrough insert (default connection). */
export function insert(params: RawInsertParams): Promise<RawInsertSummary>;
/** Backpressured streaming insert (default connection). */
export function insert(params: StreamInsertParams): Promise<StreamInsertSummary>;

/**
 * Options for {@link Session.queryStream}.
 */
export interface StreamOptions {
  /** Output format (default "JSONEachRow"). rows() needs a JSON row format. */
  format?: string;
  /** Abort between chunks (real cancellation for streaming). */
  signal?: AbortSignal;
}

/**
 * One materialized chunk of a streaming result.
 */
export interface StreamChunk {
  readonly numRows: number;
  readonly numBytes: number;
  /** Raw chunk bytes in the chosen format. */
  raw(): Uint8Array;
  /** UTF-8 text of the chunk. */
  text(): string;
  /** Parsed rows (requires a JSON row format). */
  rows<T = unknown>(): T[];
}

/**
 * AsyncIterable over streaming result chunks. Cancelled/freed automatically on
 * completion, early break, throw, or an explicit cancel().
 */
export interface ChdbQueryStream extends AsyncIterable<StreamChunk> {
  readonly closed: boolean;
  /** Row-level async iterator (flattens chunk.rows()). */
  rows<T = unknown>(): AsyncIterableIterator<T>;
  /** Node Readable (object mode) over rows. */
  toReadable(): import('stream').Readable;
  /**
   * Cancel the stream and release resources. Throws inside a scalar function,
   * which cannot use chdb, and the stream stays open.
   */
  cancel(): void;
}

/** Incremental Arrow C Data reader; batches are apache-arrow RecordBatch objects. */
export interface ChdbArrowReader extends AsyncIterable<unknown> {
  readonly closed: boolean;
  /** Available after the first fetch, including for an empty result. */
  readonly schema: unknown | null;
  /** Cancel the reader. Throws inside a scalar function, and the reader stays open. */
  cancel(): void;
}

export interface DirectArrowOptions {
  /** Abort the caller's wait; an already-running buffered query finishes natively before teardown. */
  signal?: AbortSignal;
  /** Degrade otherwise unmappable engine types to Arrow Binary. Default false. */
  unsupportedAsBinary?: boolean;
  /** Export ClickHouse String as Arrow Utf8 (default) or Binary. */
  stringAsString?: boolean;
  /** Preserve LowCardinality as a dictionary (Utf8/Binary values, Int32/UInt32 indices). */
  lowCardinalityAsDictionary?: boolean;
}

/**
 * A scalar function written in JavaScript, callable from SQL by `name`.
 *
 * Arguments map to JS values by their ClickHouse types: `Bool` to boolean;
 * `Int8`–`Int32`, `UInt8`–`UInt32`, `Float32` and `Float64` to number;
 * `Int64` and `UInt64` to bigint; `String` and `FixedString(N)` to string (a
 * Uint8Array with `binaryStrings`); `Date`, `Date32`, `DateTime` and
 * `DateTime64` to Date; NULL to null. A result goes back the same way:
 * `Int64`/`UInt64` also take an integer number and `String` a Uint8Array, and
 * null is allowed only for a `Nullable` return type. Other types are refused at
 * registration.
 */
export interface ScalarFunctionDefinition {
  /** Name to call it by. It must not be taken by a built-in or any other function. */
  name: string;
  /**
   * ClickHouse types of the arguments, e.g. `['Int64', 'String']`. An argument
   * of another type is accepted when it converts without loss (an `Int32` for
   * an `Int64`) and arrives converted. `Nullable(...)` and `LowCardinality(...)`
   * mean the same as the type inside them.
   */
  parameterTypes: readonly string[];
  /** ClickHouse type of the result, e.g. `'Nullable(String)'`. */
  returnType: string;
  /** Computes one row. Exactly one of rowFunction and batchFunction is given. */
  rowFunction?: (...args: any[]) => unknown;
  /** Computes a block of rows: `columns[i][r]` is argument i of row r; returns rowCount values. */
  batchFunction?: (columns: unknown[][], rowCount: number) => unknown[];
  /** May return different results for the same arguments, like rand(): never folded into one call. */
  volatile?: boolean;
  /** Receive rows with NULL arguments too. By default such a row yields NULL without a call. */
  specialHandling?: boolean;
  /** Pass `String` and `FixedString` arguments as Uint8Array, for bytes that are not valid UTF-8. */
  binaryStrings?: boolean;
}

/**
 * Registers a scalar function written in JavaScript. The registry is
 * process-wide: every connection and Session can call it, including later
 * ones, until {@link dropScalarFunction}. It runs on the thread that
 * registered it, once per block of rows, while queries wait for it.
 *
 * Registration goes through a connection that is already open, or else opens
 * the standalone default connection, as {@link query} would. In a Worker,
 * prefer {@link Session.registerScalarFunction}.
 *
 * Throws a `TypeError` for a malformed definition or a type without a JS
 * mapping, a `ChdbQueryError` when chDB refuses it (a taken name, an invalid
 * type), and `CHDB_ABI` when the loaded libchdb predates chdb-core
 * v26.11.2-rc.3.
 *
 * The function's own JS cannot use chdb: queries, `close()` and `cancel()`
 * throw there, and leave what they would have closed open.
 */
export function registerScalarFunction(definition: ScalarFunctionDefinition): void;

/**
 * Drops a scalar function registered from any thread or Session. A query that
 * is already using it finishes with it. Throws a `ChdbQueryError` for a name
 * that is not registered.
 */
export function dropScalarFunction(name: string): void;

/**
 * Options for constructing a {@link Session}.
 */
export interface SessionOptions {
  /**
   * Opt-in: install SIGINT/SIGTERM handlers that close this session. Default
   * is `false` (a library must not steal the user's signals). These handlers
   * never call `process.exit`; the app decides how to terminate.
   */
  installSignalHandlers?: boolean;
  /**
   * Extra argv entries for the engine, in `clickhouse local` command-line
   * form:
   *
   * ```js
   * new Session('./db', {
   *   connectionArgs: [
   *     '--async_load_databases=0',              // load databases synchronously
   *     '--async_load_system_database=0',        // and the system tables too
   *     '--tables_loader_foreground_pool_size=4',
   *     '--restore_threads=1',
   *     '--output_format_json_quote_64bit_integers=1',
   *     '--config-file=/etc/my-chdb.xml',
   *   ],
   * })
   * ```
   *
   * These have to be given at connect rather than as `SET` statements. Some
   * are server configuration and not settings at all (`--config-file`), and
   * the ones governing how the data directory loads have already taken effect
   * before a query could run — so there is no later moment at which setting
   * them would mean anything.
   *
   * Two forms are refused, both by the addon, so both throw here:
   *
   * - `--path`, in any spelling. The data directory is the connection
   *   registry's key and comes from the first constructor argument; a setting
   *   that moved it would leave the registry and the engine describing
   *   different places.
   * - anything containing a NUL byte. It truncates the argument at the C
   *   boundary, and a truncated prefix can be an option that takes the next
   *   entry as its value — which is how `--path` gets smuggled past the check
   *   above.
   *
   * Everything else the engine accepts on a command line is passed through
   * verbatim, unvalidated: a name this build does not know, or a malformed
   * value, is the engine's to reject.
   */
  connectionArgs?: readonly string[];
}

/**
 * Session class for managing queries and temporary paths.
 */
export class Session {
  /**
   * The path used for the session. This could be a temporary path or a provided path.
   */
  path: string;

  /**
   * Indicates whether the path is a temporary directory or not.
   */
  isTemp: boolean;

  /**
   * The opaque native connection handle, or null after cleanup().
   */
  connection: unknown;

  /**
   * Creates a new session. If no path is provided, a temporary directory is created.
   *
   * @param path Optional path for the session. If not provided, a temporary directory is used.
   * @param opts Optional session options.
   */
  constructor(path?: string, opts?: SessionOptions);

  /**
   * True while the native connection is live (i.e. not yet closed).
   */
  get open(): boolean;

  /**
   * Executes a session-bound query.
   * 
   * @param query The query string to execute.
   * @param format The format for the query result, default is "CSV".
   * @returns The query result as a string.
   */
  query(query: string, format?: string): string;

  /**
   * Executes a query with parameters using the chdb addon.
   * 
   * @param query The query string to execute.
   * @param binding arguments for parameters defined in the query.
   * @param format The format for the query result, default is "CSV".
   * @returns The query result as a string.
   */

  queryBind(query:string, args: object, format?: string): string;

  /**
   * Executes a session-bound query asynchronously (non-blocking).
   */
  queryAsync(query: string, opts?: QueryOptions): Promise<ChdbResult>;

  /** Direct Arrow C Data output (no IPC); requires the optional apache-arrow peer. */
  queryArrow(query: string, opts?: DirectArrowOptions): Promise<unknown>;

  /** Materialize direct C Data batches with server-side {name:Type} parameters. */
  queryArrowBind(query: string, params: object, opts?: DirectArrowOptions): Promise<unknown>;

  /** Pulls one typed Arrow batch per native fetch; cancel on partial consumption. */
  queryArrowStream(query: string, opts?: DirectArrowOptions): ChdbArrowReader;

  /** Incremental direct C Data result with server-side {name:Type} parameters. */
  queryArrowStreamBind(query: string, params: object, opts?: DirectArrowOptions): ChdbArrowReader;

  /**
   * Executes a session-bound parameterized query asynchronously.
   */
  queryBindAsync(query: string, params: object, opts?: QueryOptions): Promise<ChdbResult>;

  /**
   * Inserts rows via an inline multi-row INSERT. Async; never reads stdin.
   */
  insert(params: InsertParams): Promise<InsertSummary>;
  /** raw passthrough insert on this session's connection. */
  insert(params: RawInsertParams): Promise<RawInsertSummary>;
  /** Backpressured streaming insert on this session's connection. */
  insert(params: StreamInsertParams): Promise<StreamInsertSummary>;

  /**
   * Streams a query result chunk-by-chunk (only one active stream per session).
   */
  queryStream(query: string, opts?: StreamOptions): ChdbQueryStream;

  /**
   * Like {@link queryStream}, but binds `{name:Type}` placeholders server-side
   * from `params` (values never enter the SQL text, so a streamed read is as
   * injection-safe as {@link queryBindAsync}). Throws a typed `ChdbBindError`
   * synchronously on a bad param value.
   */
  queryStreamBind(query: string, params: object, opts?: StreamOptions): ChdbQueryStream;

  /**
   * Same as the standalone {@link registerScalarFunction}, through this
   * session's connection. The function is process-wide and outlives the
   * session.
   */
  registerScalarFunction(definition: ScalarFunctionDefinition): void;

  /**
   * Same as the standalone {@link dropScalarFunction}: drops the function
   * whichever connection registered it, and works on a closed session too.
   */
  dropScalarFunction(name: string): void;

  /**
   * Closes the session: releases the native connection and, for a temporary
   * session, removes the temporary directory. Idempotent. It throws only inside
   * a scalar function, which cannot use chdb, and the session then stays open.
   */
  close(): void;

  /**
   * Alias for {@link Session.close} (v2 compatibility).
   */
  cleanup(): void;

  /**
   * `using` support: closes the session on scope exit.
   */
  [Symbol.dispose](): void;
}

/**
 * Wait until nothing native is outstanding: queries and inserts still running on
 * a libuv thread, and connections that `close()` deferred destroying behind them.
 *
 * Needed in the two cases where awaiting your own promise is not enough. An
 * aborted or timed-out call rejects immediately while the engine keeps
 * computing, so there is no promise left to wait on. And `close()` returns
 * before the connection is really gone when an operation is still using it. In
 * both cases `new Session()` refuses until this resolves.
 *
 * ```js
 * const ac = new AbortController()
 * const p = queryAsync(sql, { signal: ac.signal })
 * ac.abort()
 * await p.catch(() => {})   // rejects at once; the engine is still computing
 * await drainPending()      // now the default connection is actually free
 * const s = new Session('./data')
 * ```
 */
export function drainPending(): Promise<void>;

/**
 * Diagnostic version information for the package, the loaded libchdb, and the
 * current runtime.
 */
export function version(): {
  chdb: string;
  libchdb: string;
  platform: string;
  arch: string;
  napi?: number;
};

// Layer 3: the fluent, immutable query builder, a sibling of the pluggable
// Connection surface (`chdb/connection`), both sitting on Layer 1. `selectFrom`,
// `database`, `insertInto`, `chFn`, `chTable`, the builders, the compile output
// types, and ChdbCompileError. Generated declarations live in dist/layer3.
export * from './dist/layer3';
