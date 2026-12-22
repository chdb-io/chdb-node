const path = require('path');
const fs = require('fs');
// Resolve the native addon via the loader: per-platform subpackage in prod,
// locally compiled build/Release in dev, else a diagnostic error.
const chdbNode = require('./dist/loader.js').loadNative();
const { mkdtempSync, rmSync, realpathSync } = fs;
const { join, resolve: resolvePath } = require('path');
const os = require('os');
const { isMainThread } = require('worker_threads');
const {
  ChdbConnectionError,
  ChdbClosedError,
  ChdbAbortError,
  ChdbTimeoutError,
  ChdbInsertError,
  ChdbStreamError,
  ChdbBinaryVersionMismatchError,
  mapNativeError,
} = require('./dist/errors.js');

const streamDecoder = new TextDecoder('utf-8');

// User-facing 'arrow' is an alias for ClickHouse's Arrow IPC stream format.
// Use the async/Buffer path for Arrow (binary-safe; the sync string path would
// truncate at NUL bytes). ClickHouse compresses Arrow IPC (lz4) by default,
// which apache-arrow JS cannot decode out of the box, so for 'arrow' we prefix
// a SET that disables Arrow output compression.
function prepArrow(query, opts, defaultFormat) {
  if (opts.format === 'arrow') {
    return {
      sql: `SET output_format_arrow_compression_method='none'; ${query}`,
      format: 'ArrowStream',
    };
  }
  return { sql: query, format: opts.format || defaultFormat };
}
const { formatParamValue } = require('./dist/serialize.js');
const { ChdbResult } = require('./dist/result.js');
const { REMOVE_TREE } = require('./dist/remove-tree.js');
const { arrowTableFromDirect } = require('./dist/arrow-direct.js');
const { buildInsertSQL } = require('./dist/insert.js');
const { buildRawInsertPrefix, isRawValues, isStreamValues } = require('./dist/rawInsert.js');
const { streamInsert } = require('./dist/streamInsert.js');
const { prepareScalarFunction } = require('./dist/scalar-function.js');

// Map a native/query error into a typed ChdbInsertError (preserving message,
// clickhouseCode and cause). The engine's "(at row N)" marker is parsed into
// failedAtRow (1-based; chunk-local for streamed chunks — streamInsert
// rebases it to an absolute row number).
function asInsertError(e) {
  if (e instanceof ChdbInsertError) return e;
  const q = asQueryError(e);
  const m = /\(at row (\d+)\)/.exec(q.message);
  return new ChdbInsertError(q.message, {
    cause: q,
    clickhouseCode: q.clickhouseCode,
    failedAtRow: m ? Number(m[1]) : undefined,
  });
}

// Shared insert impl: build the inline INSERT...VALUES and run it through the
// async native path (no event-loop freeze, no stdin read -> closes #26).
function runInsert(nativeAsyncCall, params) {
  let built;
  try {
    built = buildInsertSQL(params);
  } catch (e) {
    return Promise.reject(asInsertError(e));
  }
  if (built.rowsWritten === 0) {
    return Promise.resolve({ rowsWritten: 0, bytesRead: 0, elapsed: 0 });
  }
  // Track so Session.close() defers connection teardown until this write
  // drains (see withAbortTimeout) — releasing mid-flight aborts the engine.
  const np = nativeAsyncCall(built.sql);
  trackNative(np);
  return np.then(
    (raw) => ({ rowsWritten: built.rowsWritten, bytesRead: raw.bytesRead, elapsed: raw.elapsed }),
    (e) => { throw asInsertError(e); },
  );
}

// Normalize a raw payload to a Buffer. Uint8Array views are wrapped zero-copy;
// strings are encoded once on the main thread (documented as a small-payload
// convenience — large payloads should be born as Buffers).
function toPayloadBuffer(v) {
  if (typeof v === 'string') return Buffer.from(v, 'utf8');
  if (Buffer.isBuffer(v)) return v;
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
}

// Abort/timeout wrapper for raw inserts. Same honest single-shot semantics as
// withAbortTimeout: JS settles early, the native write runs to completion and
// the payload Buffer stays pinned until it does.
function wrapRawNative(nativePromise, opts, mapOk) {
  const signal = opts && opts.signal;
  const timeout = opts && opts.timeout;
  const base = nativePromise.then(mapOk, (e) => { throw asInsertError(e); });
  // Track every raw insert (see withAbortTimeout): a connection must never be
  // released while its native write is still running on the libuv worker.
  trackNative(nativePromise);
  if (!signal && !timeout) return base;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const finish = (fn, v) => { if (!settled) { settled = true; cleanup(); fn(v); } };
    function onAbort() {
      finish(reject, new ChdbAbortError(
        'Insert aborted (the underlying write may still complete in the background)'));
    }
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (timeout) {
      timer = setTimeout(() => finish(reject, new ChdbTimeoutError(
        `Insert timed out after ${timeout}ms (the underlying write may still complete in the background)`)), timeout);
    }
    base.then((v) => finish(resolve, v), (e) => finish(reject, e));
  });
}

// Raw passthrough: the payload Buffer is handed to the native side
// zero-copy; prefix assembly and execution happen on the libuv thread.
function runRawInsert(nativeRawCall, params) {
  let built;
  try { built = buildRawInsertPrefix(params); } catch (e) { return Promise.reject(asInsertError(e)); }
  const buf = toPayloadBuffer(params.values);
  if (buf.length === 0) {
    return Promise.resolve({
      rowsWritten: 0, bytesWritten: 0,
      rowsSent: built.fmt.lineDelimited ? 0 : undefined,
      bytesSent: 0, elapsed: 0,
    });
  }
  return wrapRawNative(nativeRawCall(built.prefix, buf, built.fmt.lineDelimited), params, (raw) => ({
    // Engine-side ledger (chdb-io/chdb-core#88): includes MV-cascade writes.
    rowsWritten: raw.rowsWritten,
    bytesWritten: raw.bytesWritten,
    // Payload-side ledger: non-empty lines minus a WithNames header line.
    rowsSent: raw.rowsSent === undefined ? undefined : Math.max(0, raw.rowsSent - built.fmt.headerLines),
    bytesSent: buf.length,
    elapsed: raw.elapsed,
  }));
}

// Streaming input over the raw entry (backpressure contract; see src/streamInsert.ts).
function runStreamInsert(nativeRawCall, params) {
  let built;
  try { built = buildRawInsertPrefix(params); } catch (e) { return Promise.reject(asInsertError(e)); }
  if (!built.fmt.lineDelimited || built.fmt.headerLines !== 0) {
    return Promise.reject(new ChdbInsertError(
      `Format '${params.format}' cannot be safely re-chunked for stream input ` +
      '(CSV may hold raw newlines inside quoted fields; WithNames headers cannot repeat per chunk). ' +
      'Use JSONEachRow/JSONCompactEachRow/TabSeparated for streams, or a single-shot Buffer insert.'));
  }
  // NOTE: objectMode streams are NOT pre-rejected — Readable.from() is
  // objectMode even when it yields Buffers/strings (a perfectly good byte
  // source). Object rows are rejected at the first non-byte chunk instead
  // (streamInsert's toChunkBuffer, with the NDJSON-mapping recipe).
  const insertChunk = (data) =>
    wrapRawNative(nativeRawCall(built.prefix, data, true),
                  { signal: params.signal, timeout: params.timeout }, (raw) => raw);
  return streamInsert(insertChunk, params);
}

// insert() dispatch (never guesses on a conflicting signature; every rejected
// branch's message carries its workaround).
function dispatchInsert(nativeSqlCall, nativeRawCall, params) {
  const v = params.values;
  if (isRawValues(v)) {
    if (params.format === undefined) {
      return Promise.reject(new ChdbInsertError(
        "Raw insert requires an explicit 'format': insert({ table, values: buffer, format: 'JSONEachRow' })"));
    }
    return runRawInsert(nativeRawCall, params);
  }
  if (Array.isArray(v)) {
    if (params.format !== undefined) {
      return Promise.reject(new ChdbInsertError(
        "'format' is not supported with row arrays (reserved for chunked object inserts); " +
        "drop 'format' for the VALUES path, or pre-serialize: values = Buffer.from(rows.map(r => JSON.stringify(r)).join('\\n') + '\\n')"));
    }
    return runInsert(nativeSqlCall, params);
  }
  if (isStreamValues(v)) {
    if (params.format === undefined) {
      return Promise.reject(new ChdbInsertError(
        "Stream insert requires an explicit 'format' (e.g. 'JSONEachRow')"));
    }
    return runStreamInsert(nativeRawCall, params);
  }
  return runInsert(nativeSqlCall, params);
}

function emptyResult() {
  return new ChdbResult({ bytes: new Uint8Array(0), elapsed: 0, rowsRead: 0, bytesRead: 0 });
}

// Wrap a native query Promise ({bytes,elapsed,...}) into a ChdbResult, applying
// optional AbortSignal / timeout. Single-shot queries cannot be truly cancelled
// (no interrupt in the C ABI), so abort/timeout reject early and the native
// computation runs to completion in the background — the message says so.
function withAbortTimeout(nativePromise, opts) {
  const signal = opts && opts.signal;
  const timeout = opts && opts.timeout;
  // Track EVERY async query, not just the abort/timeout ones. The native op
  // runs on a libuv worker; if a connection is released (CloseConnection)
  // while its query is still executing on that worker, the in-process engine
  // is torn down mid-op — which aborts the engine (code 236) and, on some
  // platforms, leaves the worker blocked inside chdb_query so its promise
  // NEVER settles (the caller's `await` hangs until the test timeout). Plain
  // queryAsync (no signal/timeout) used to skip tracking, so close() saw an
  // empty pendingNativeOps and tore the connection down mid-flight. Tracking
  // here makes Session.close() defer teardown until the op drains.
  trackNative(nativePromise);
  if (!signal && !timeout) {
    return nativePromise.then((raw) => new ChdbResult(raw), (e) => { throw asQueryError(e); });
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const finish = (fn, v) => { if (!settled) { settled = true; cleanup(); fn(v); } };
    function onAbort() {
      finish(reject, new ChdbAbortError(
        'Query aborted (the underlying computation may still run to completion in the background)'));
    }
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (timeout) {
      timer = setTimeout(() => finish(reject, new ChdbTimeoutError(
        `Query timed out after ${timeout}ms (the underlying computation may still run in the background)`)), timeout);
    }
    nativePromise.then(
      (raw) => finish(resolve, new ChdbResult(raw)),
      (e) => finish(reject, asQueryError(e)),
    );
  });
}

// Direct Arrow returns an apache-arrow Table rather than a ChdbResult. Match
// queryAsync's early-settle abort without wrapping the typed value or releasing
// the connection while its native worker is still running.
function withArrowAbort(promise, signal) {
  trackNative(promise);
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      fn(value);
    };
    const onAbort = () => finish(reject, new ChdbAbortError(
      'Arrow query aborted (the underlying computation may still run to completion in the background)'));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    promise.then((value) => finish(resolve, value), (error) => finish(reject, error));
  });
}

// Parameterized queries set+reset parameter state around each call
// (chdb-core's CApiQueryParameterGuard). With the bundled libchdb this set/reset
// is NOT isolated per connection under real concurrency: two parameterized
// queries running at the same time on DIFFERENT connections clobber each other
// (wrong values / "Substitution not set", code 456) — and the resulting race can
// fatally abort the in-process engine (code 236). (Thread-based bindings like
// chdb-python rarely surface this because the GIL serializes the short
// set/clear/execute window; node's libuv worker pool runs them with true
// parallelism and reliably hits it under CI scheduling.) We therefore serialize
// the parameterized async path through a SINGLE process-wide chain shared by the
// default connection and every Session. Non-parameterized queries are never
// chained and run in parallel (the multi-connection win). The chain advances on
// NATIVE completion (not on early abort/timeout), so an aborted param query still
// fully drains before the next starts.
const globalParamChain = { tail: Promise.resolve() };

function runExclusiveParam(chain, startNative, opts) {
  // Pre-check the caller's cancellation BEFORE the chain head fires startNative.
  // Otherwise a query that was queued behind earlier param queries and whose
  // caller already observed CHDB_ABORT/CHDB_TIMEOUT (settled early by
  // withAbortTimeout) would still dispatch the native call when its turn came up,
  // leaking unintended side effects (e.g. queued DDL/DML). The chain still
  // advances on the guarded promise so the next queued query is not stalled.
  const signal = opts && opts.signal;
  const timeout = opts && opts.timeout;
  const deadline = timeout ? Date.now() + timeout : 0;
  const guardedStart = () => {
    if (signal && signal.aborted) {
      return Promise.reject(new ChdbAbortError(
        'Query aborted before execution (queued behind earlier parameterized queries)'));
    }
    if (deadline && Date.now() >= deadline) {
      return Promise.reject(new ChdbTimeoutError(
        `Query timed out (${timeout}ms) before execution (queued behind earlier parameterized queries)`));
    }
    return startNative();
  };
  const nativeP = chain.tail.then(guardedStart);
  chain.tail = nativeP.then(() => {}, () => {});
  return withAbortTimeout(nativeP, opts);
}

// Format a JS params object into { name: paramString } for server-side binding
// (chdb_query_with_params). Throws ChdbBindError (typed) on bad values; that
// propagates as-is.
function formatParams(args) {
  const bound = {};
  for (const k of Object.keys(args || {})) {
    bound[k] = formatParamValue(args[k]);
  }
  return bound;
}

// Temp-dir prefix. The previous binding used 'tmp-chdb-node' — that has no
// separator before mkdtemp's random suffix, and 'tmp-' is redundant since the
// dir already lives under os.tmpdir(). 'chdb-node-' is a clean, recognizable
// prefix that the cleanup safety gate below keys on (basename must start with
// it before we will ever delete a directory).
const TMP_PREFIX = 'chdb-node-';

// Map an error thrown by the native addon to a typed ChdbError, preserving the
// original message (so v2 string matching keeps working) and chaining .cause.
function asQueryError(e) {
  if (e && typeof e.code === 'string' && e.code.startsWith('CHDB_')) return e;
  const message = e && e.message != null ? String(e.message) : String(e);
  return mapNativeError(message, undefined, e);
}

function asConnectionError(e) {
  if (e instanceof ChdbConnectionError) return e;
  const message = e && e.message != null ? String(e.message) : String(e);
  return new ChdbConnectionError(message, { cause: e });
}

// The full native Arrow contract is first tested against chdb-core
// v26.11.0-rc.3 (including the #323 ownership fix). SELECT version() reports a different
// ClickHouse build number; EngineVersion is the release identity to compare.
function _assertArrowCore() {
  const version = String(chdbNode.EngineVersion());
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?$/.exec(version);
  const current = match && match.slice(1, 4).map(Number);
  const minimum = [26, 11, 0];
  const older = !current || current.some((part, i) => {
    for (let j = 0; j < i; j++) if (current[j] !== minimum[j]) return false;
    return part < minimum[i];
  });
  if (older || (current.every((v, i) => v === minimum[i]) && match[4] && Number(match[4]) < 3)) {
    throw new ChdbBinaryVersionMismatchError(
      `Native Arrow requires chdb-core >= v26.11.0-rc.3 (loaded ${version})`);
  }
}

// Scalar functions need chdb_create_scalar_function, which the addon looks up
// in the loaded libchdb at run time so that an older engine still loads. An
// installed @chdb/lib-* package can also carry an addon from before this API.
function assertScalarFunctionAbi() {
  if (typeof chdbNode.RegisterScalarFunction !== 'function') {
    throw new ChdbBinaryVersionMismatchError(
      'This native addon predates scalar functions; install a @chdb/lib-* package built with them');
  }
  if (!chdbNode.ScalarFunctionsAvailable()) {
    throw new ChdbBinaryVersionMismatchError(
      'Scalar functions need chdb-core v26.11.2-rc.3 or later: the loaded libchdb ' +
      `(${chdbNode.EngineVersion()}) lacks the scalar function ABI`);
  }
}

// connection is a Session's, or null for any connection already open (this
// thread's first), else the standalone default. Functions are process-wide
// whichever it is.
function registerScalarFunctionOn(connection, definition) {
  const prepared = prepareScalarFunction(definition); // TypeError on a malformed definition
  assertScalarFunctionAbi();
  try {
    chdbNode.RegisterScalarFunction(connection, prepared);
  } catch (e) {
    throw asQueryError(e);
  }
}

function registerScalarFunction(definition) {
  registerScalarFunctionOn(null, definition);
}

function dropScalarFunction(name) {
  if (typeof name !== 'string' || name === '' || name.includes('\0')) {
    throw new TypeError('dropScalarFunction takes the name of a scalar function');
  }
  assertScalarFunctionAbi();
  try {
    chdbNode.DropScalarFunction(name);
  } catch (e) {
    throw asQueryError(e);
  }
}

// A scalar function's JS cannot reach chDB: the addon refuses every call that
// would, since the query that called the function is waiting for it. A close
// or a cancel marks itself done before its native call, which runs now or once
// earlier work drains, so it asks first and a refusal leaves it as it was. An
// addon from before scalar functions cannot be inside one.
function assertOutsideScalarFunction() {
  if (typeof chdbNode.AssertOutsideScalarFunction !== 'function') return;
  try {
    chdbNode.AssertOutsideScalarFunction();
  } catch (e) {
    throw asQueryError(e);
  }
}

// For what an AbortSignal does: abort() runs its listeners where it is called,
// and a listener that throws is an uncaught exception. Inside a scalar function
// the action waits until the function has returned.
function whenOutsideScalarFunction(action) {
  try {
    assertOutsideScalarFunction();
  } catch (_) {
    setTimeout(action, 0);
    return;
  }
  action();
}

// One materialized chunk of a streaming result.
class StreamChunk {
  constructor(bytes, numRows, format) {
    this._bytes = bytes;
    this.numRows = numRows;
    this.numBytes = bytes.length;
    this._format = format;
  }
  raw() { return this._bytes; }
  text() { return streamDecoder.decode(this._bytes); }
  rows() {
    if (this._format === 'JSONEachRow' || this._format === 'JSONCompactEachRow') {
      const t = this.text().replace(/\n$/, '');
      return t.length ? t.split('\n').map((l) => JSON.parse(l)) : [];
    }
    throw new ChdbStreamError(
      `rows() requires a JSON row format (got ${this._format}); use raw()/text() instead`);
  }
}

// AsyncIterable over StreamChunks. Each fetch runs off the event loop; the
// stream is cancelled/freed on completion, break, throw, or cancel().
class ChdbQueryStream {
  constructor(handle, format, signal) {
    this._handle = handle;
    this._format = format;
    this._signal = signal;
    this._closed = false;
    this._inflight = null; // the fetch currently on a libuv thread, if any
    activeStreams.add(this);
  }

  get closed() { return this._closed; }

  async *[Symbol.asyncIterator]() {
    try {
      while (true) {
        // cancel() may have landed while the previous fetch was in flight. Issuing
        // another one would race the destroy it deferred onto that fetch.
        if (this._closed) break;
        if (this._signal && this._signal.aborted) {
          throw new ChdbAbortError('Stream aborted');
        }
        let raw;
        try {
          // Tracked like every other native op (see withAbortTimeout): a fetch
          // runs on a libuv thread against this stream's connection, so a
          // Session.close() or a teardown that does not wait for it destroys the
          // connection mid-op and aborts the engine for the whole process.
          // Streaming was the one path that skipped tracking.
          this._inflight = trackNative(chdbNode.StreamFetch(this._handle));
          raw = await this._inflight;
        } catch (e) {
          const cancelling = this._closed;
          this._closed = true;
          // cancel() may already be waiting for this fetch before destroying
          // the native handle. In that case only its destroy callback retires
          // the stream; releasing Arrow input here would be too early.
          if (!cancelling) {
            activeStreams.delete(this);
            flushArrowIdle();
          }
          throw new ChdbStreamError(asQueryError(e).message, { cause: e });
        } finally {
          this._inflight = null;
        }
        if (raw.done) {
          const cancelling = this._closed;
          this._closed = true;
          if (!cancelling) {
            activeStreams.delete(this);
            flushArrowIdle();
          }
          break;
        }
        yield new StreamChunk(raw.bytes, raw.numRows, this._format);
      }
    } finally {
      this.cancel();
    }
  }

  // Row-level sugar: flattens chunk.rows() across the stream.
  async *rows() {
    for await (const chunk of this) {
      for (const row of chunk.rows()) yield row;
    }
  }

  // Node Readable (object mode) over rows.
  toReadable() {
    const { Readable } = require('stream');
    return Readable.from(this.rows());
  }

  cancel() {
    if (this._closed) return;
    // The destroy below swallows what StreamCancel throws, so a refusal from
    // inside a scalar function would leave this closed and the stream running.
    assertOutsideScalarFunction();
    this._closed = true;
    const destroy = () => {
      try { chdbNode.StreamCancel(this._handle); } catch (_) { /* best effort */ }
      activeStreams.delete(this);
      flushArrowIdle();
    };
    // StreamCancel destroys the stream handle synchronously, and the fetch worker
    // reads that handle without holding a lock. Destroying it while a fetch is
    // executing pulls it out from under the worker. Wait for the fetch, and
    // register the wait so a Session.close() defers behind the destroy too.
    if (this._inflight) {
      const deferred = this._inflight.then(destroy, destroy);
      pendingNativeOps.add(deferred);
      deferred.finally(() => pendingNativeOps.delete(deferred));
    } else {
      destroy();
    }
  }
}

// Typed C Data stream. Each native fetch produces at most one RecordBatch;
// bytes are copied and C callbacks released before the JS batch is exposed.
class ChdbArrowReader {
  constructor(handle, signal) {
    this._handle = handle;
    this._closed = false;
    this._inflight = null;
    this._iterating = false;
    this._signal = signal;
    this._onAbort = signal ? () => whenOutsideScalarFunction(() => this.cancel()) : null;
    if (signal) signal.addEventListener('abort', this._onAbort, { once: true });
    this.schema = null; // available after the first fetch, even for zero rows
    activeStreams.add(this);
  }
  get closed() { return this._closed; }
  _removeAbortListener() {
    if (this._signal) this._signal.removeEventListener('abort', this._onAbort);
  }

  async *[Symbol.asyncIterator]() {
    if (this._iterating) throw new ChdbStreamError("Arrow reader already has an active iterator");
    this._iterating = true;
    try {
      if (this._signal && this._signal.aborted) throw new ChdbAbortError('Arrow stream aborted');
      while (!this._closed) {
        let raw;
        try {
          this._inflight = trackNative(chdbNode.FetchArrowStream(this._handle));
          raw = await this._inflight;
        } catch (e) {
          const cancelling = this._closed;
          this._closed = true;
          this._removeAbortListener();
          if (!cancelling) {
            activeStreams.delete(this);
            flushArrowIdle();
          }
          if (this._signal && this._signal.aborted) throw new ChdbAbortError('Arrow stream aborted', { cause: e });
          throw asQueryError(e);
        } finally {
          this._inflight = null;
        }
        if (this._signal && this._signal.aborted) throw new ChdbAbortError('Arrow stream aborted');
        if (this._closed) break;
        const table = arrowTableFromDirect(raw);
        this.schema = table.schema;
        if (raw.done) {
          const cancelling = this._closed;
          this._closed = true;
          this._removeAbortListener();
          if (!cancelling) {
            activeStreams.delete(this);
            flushArrowIdle();
          }
          break;
        }
        for (const batch of table.batches) {
          yield batch;
          // An abort while the caller holds a batch closes this reader. When
          // iteration resumes, report truncation instead of silently ending.
          if (this._signal && this._signal.aborted) throw new ChdbAbortError('Arrow stream aborted');
        }
      }
    } finally {
      this._iterating = false;
      this.cancel();
    }
  }

  cancel() {
    if (this._closed) return;
    // As for ChdbQueryStream.cancel(): refused before anything is marked.
    assertOutsideScalarFunction();
    this._closed = true;
    this._removeAbortListener();
    const destroy = () => {
      try { chdbNode.CancelArrowStream(this._handle); } catch (_) { /* best effort */ }
      activeStreams.delete(this);
      flushArrowIdle();
    };
    if (this._inflight) {
      const deferred = this._inflight.then(destroy, destroy);
      pendingNativeOps.add(deferred);
      deferred.finally(() => pendingNativeOps.delete(deferred));
    } else {
      destroy();
    }
  }
}

// Standalone exported query function
function query(query, format = "CSV") {
  if (!query) {
    return "";
  }
  try {
    return chdbNode.Query(query, format);
  } catch (e) {
    throw asQueryError(e);
  }
}

function queryBind(query, args = {}, format = "CSV") {
  if (!query) {
    return "";
  }
  const bound = formatParams(args); // may throw a typed ChdbBindError
  try {
    return chdbNode.QueryWithParams(query, format, bound);
  } catch (e) {
    throw asQueryError(e);
  }
}

// Ops running on the shared default connection, counted separately from
// pendingNativeOps. Opening a Session destroys that connection — libchdb binds
// one data directory per process, so the in-memory default has to yield — and
// destroying it mid-op is what leaves a worker blocked inside libchdb with its
// promise never settling. new Session() consults this to refuse instead.
//
// A counter, and decremented from a handler attached before any caller's, so a
// caller that awaits its own query sees zero on the next line rather than
// racing the bookkeeping.
let pendingDefaultOps = 0;
const releaseDefaultOp = () => { pendingDefaultOps--; };
function trackDefault(nativePromise) {
  pendingDefaultOps++;
  nativePromise.then(releaseDefaultOp, releaseDefaultOp);
  return nativePromise;
}

// v3 async (non-blocking) standalone query. opts: { format?, signal?, timeout? }
function queryAsync(query, opts = {}) {
  if (!query) return Promise.resolve(emptyResult());
  const { sql, format } = prepArrow(query, opts, "CSV");
  return withAbortTimeout(trackDefault(chdbNode.QueryAsync(sql, format)), opts);
}

function queryBindAsync(query, params = {}, opts = {}) {
  if (!query) return Promise.resolve(emptyResult());
  const { sql, format } = prepArrow(query, opts, "CSV");
  let bound;
  try { bound = formatParams(params); } catch (e) { return Promise.reject(e); }
  return runExclusiveParam(globalParamChain, () => trackDefault(chdbNode.QueryAsync(sql, format, bound)), opts);
}

// v3 insert (default connection). Dispatches on the shape of `values`:
// row arrays -> inline VALUES; Buffer/Uint8Array/string + format -> raw
// passthrough; Readable/AsyncIterable + format -> backpressured stream insert.
function insert(opts) {
  return dispatchInsert(
    (sql) => trackDefault(chdbNode.QueryAsync(sql, "CSV")),
    (prefix, buf, countLines) => trackDefault(chdbNode.InsertRawAsync(prefix, buf, countLines)),
    opts || {});
}

// Track open sessions so a normal process exit can release native connections
// and remove temp dirs even when the user forgot to close. This
// complements the native env cleanup hook + std::atexit backstop.
const openSessions = new Set();

// Track EVERY in-flight native async operation (async query/insert), keyed on
// NATIVE completion. There is no interrupt in the C ABI, so the native
// computation runs on the libuv thread to completion regardless of when the JS
// promise settles — whether early (an abort/timeout reject) or normally. A
// connection torn down while one of its ops is still running is a use-after-free
// on that connection: it aborts the shared in-process engine ("server is
// shutting down due to a fatal error", ABORTED), cascading into later work, and
// on some platforms leaves the worker blocked so its promise never settles (the
// caller's await hangs). We therefore drain pending ops before closing a
// connection (close() below) and in test teardown. Each tracked promise settles
// on NATIVE completion and never rejects — for early-settled ops the caller
// already received the mapped error; here we only need the timing.
//
// NB: plain queryAsync/insert (no signal/timeout) MUST be tracked too, not just
// the abort/timeout ones — close() landing mid-flight on an untracked op was the
// macos-14/Node-20 120s hang (chdb-io/chdb-node#53).
const pendingNativeOps = new Set();
// Arrow sources are process-wide in core. A registration cannot be released
// while *any* native query or lazy stream may still be scanning its buffers.
// Keep teardown waits separate from native work so a deferred close does not
// wait on itself. This deliberately errs on the side of delaying release when
// an unrelated stream is open rather than guessing which SQL reads a name.
const activeNativeOps = new Set();
const activeStreams = new Set();
const arrowIdleTasks = new Set();
const arrowRegistrations = new Map();
let defaultArrowGeneration = 0;

function arrowBusy() {
  return activeNativeOps.size > 0 || activeStreams.size > 0;
}
function flushArrowIdle() {
  if (arrowBusy()) return;
  for (const task of [...arrowIdleTasks]) {
    arrowIdleTasks.delete(task);
    task();
  }
}
function whenArrowIdle(task) {
  if (arrowBusy()) arrowIdleTasks.add(task);
  else task();
}
function retireArrowRegistrations(connection) {
  for (const [token, entry] of arrowRegistrations) {
    if (entry.connection === connection) arrowRegistrations.delete(token);
  }
}
function trackNative(nativePromise) {
  const done = nativePromise.then(() => {}, () => {});
  pendingNativeOps.add(done);
  activeNativeOps.add(done);
  done.then(() => {
    pendingNativeOps.delete(done);
    activeNativeOps.delete(done);
    flushArrowIdle();
  });
  return nativePromise;
}

// Connections that close() has released logically but not yet destroyed,
// because ops were still running on them. The engine still counts them against
// the one-data-directory limit, so a session at a DIFFERENT path cannot open
// until they finish — and the error the engine gives for that says "close the
// current session", which the caller already did.
//
// Keyed by normalized data directory, because same-path sessions coexist: a
// teardown pending on one of them is no reason to refuse another at that path.
// Counted per key since several connections can share a directory.
const pendingTeardownPaths = new Map();
function addPendingTeardown(key) {
  pendingTeardownPaths.set(key, (pendingTeardownPaths.get(key) || 0) + 1);
}
function removePendingTeardown(key) {
  const n = pendingTeardownPaths.get(key);
  if (n === undefined) return;
  if (n <= 1) pendingTeardownPaths.delete(key); else pendingTeardownPaths.set(key, n - 1);
}

// Temporary directories to delete, by the same key. Windows cannot delete a file
// the engine has open, and trying again would block the thread that has to close
// it, so there the removal waits for the last connection to the directory.
const pendingRemovals = new Map();
function removeWhenClosed(key, remove) {
  pendingRemovals.set(key, remove);
  runPendingRemoval(key);
}
function runPendingRemoval(key) {
  const remove = pendingRemovals.get(key);
  if (!remove) return;
  if (process.platform === 'win32' &&
      (pendingTeardownPaths.has(key) || [...openSessions].some((s) => s._key === key))) return;
  pendingRemovals.delete(key);
  try { remove(); } catch (_) { /* best effort */ }
}

// Wait until nothing native is outstanding: queries and inserts still running on
// a libuv thread, and connections whose destruction close() deferred behind them.
//
// Two situations need this and cannot be handled by awaiting your own promise.
// An aborted or timed-out call rejects immediately while the engine keeps
// computing — there is no promise left to wait on. And close() returns before
// the connection is actually gone when an op is still using it. In both cases
// the next `new Session()` refuses, and this is the wait that clears it.
//
// Loops rather than snapshotting: a deferred teardown can be registered while
// the drain is already running, and it has to be waited for too.
async function drainPending() {
  while (pendingNativeOps.size > 0) {
    await Promise.allSettled([...pendingNativeOps]);
  }
}

// Same thing under the name the test harness has always used.
function _drainPendingOps() {
  return drainPending();
}

// Force-close every session still open in this process. Internal helper for
// test teardown: chdb-core binds one data directory per process, so a single
// test that creates a Session and never closes it (e.g. it threw before its own
// close) blocks every later `new Session()` with a DIFFERENT path (same-path
// sessions would coexist). A global afterEach calling this guarantees no session
// leaks across test boundaries, instead of relying on every test to clean up
// perfectly.
function _closeAllSessions() {
  for (const s of [...openSessions]) {
    try { s.close(); } catch (_) { /* best effort */ }
  }
}

let exitHookInstalled = false;
function ensureExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  const teardown = () => {
    for (const s of openSessions) {
      try { s.close(); } catch (_) { /* best effort */ }
    }
    // Then what the sessions do not cover: the standalone default connection,
    // which the addon opens on first use, and any connection close() had to
    // defer. The addon closes the idle ones and stops the engine here, before
    // C exit(), because its atexit backstop runs after statics the engine
    // still needs are destroyed: a process.exit() with MergeTree merges in
    // flight on the default connection crashed there. As with the sessions, an
    // 'exit' listener that runs after this one finds the engine closed. Main
    // thread only: the connections and the engine are process-wide, and a
    // worker that exits must not close them under the main thread.
    if (isMainThread && typeof chdbNode.ExitTeardown === 'function') {
      try { chdbNode.ExitTeardown(); } catch (_) { /* best effort */ }
    }
  };
  process.on('exit', teardown);
  // Deno.exit() skips the process 'exit' event and dispatches 'unload'
  // instead. Running both is harmless: the second finds nothing left to do.
  if (typeof Deno !== 'undefined' && typeof globalThis.addEventListener === 'function') {
    globalThis.addEventListener('unload', teardown);
  }
}
// Installed up front rather than with the first Session: the standalone
// functions reach the engine through that default connection without one.
ensureExitHook();

// Session class with connection-based path handling
const SESSION_SIGNALS = ['SIGINT', 'SIGTERM'];

class Session {
  #closed = false;
  #signalHandler = null; // opt-in signal handler, deregistered on close()

  constructor(path = "", opts = {}) {
    // Opening a session destroys the shared default connection: libchdb binds
    // one data directory per process, so the in-memory default has to yield.
    // Destroying it while a query is still running on it is not survivable —
    // the engine aborts for the rest of the process, and on macOS the worker
    // can stay blocked inside libchdb so its promise never settles, which turns
    // into an unexplained hang somewhere later. The constructor is synchronous
    // and cannot wait, so it refuses and says what to await instead.
    if (pendingDefaultOps > 0) {
      throw new ChdbConnectionError(
        `Cannot open a session while ${pendingDefaultOps} standalone ` +
        `${pendingDefaultOps === 1 ? 'operation is' : 'operations are'} still running on the ` +
        `default connection. Opening a session closes that connection, and closing ` +
        `it mid-operation aborts the engine for the whole process. Await the ` +
        `operation, or \`await drainPending()\` — an aborted or timed-out call ` +
        `rejects straight away but the engine keeps computing, so there may be no ` +
        `promise left to await.`);
    }
    // A session that close() could not destroy yet still holds the process's one
    // data directory, so a session at a DIFFERENT directory cannot open until it
    // lands. Left to the engine that surfaces as "only one active data directory
    // per process; close the current session" — misleading advice for a caller
    // who did exactly that.
    //
    // Same directory is unaffected: those connections coexist by design, and the
    // deferred teardown releases one connection, not the directory. A blanket
    // refusal here would reject a supported pattern.
    if (pendingTeardownPaths.size > 0) {
      // "" is never a real key, so a fresh temp directory always counts as
      // different — which it is.
      const requested = path === "" ? "" : resolvePath(path);
      const blocking = [...pendingTeardownPaths.keys()].filter((k) => k !== requested);
      if (blocking.length > 0) {
        throw new ChdbConnectionError(
          `Cannot open a session at ${requested || "a new temporary directory"} yet: ` +
          `a closed session at ${blocking[0]} is still releasing its connection, ` +
          `because operations were running when close() was called. close() does ` +
          `not destroy a connection out from under a running operation, and the ` +
          `engine binds one data directory per process. \`await drainPending()\` ` +
          `first, or open at the same path, which is allowed.`);
      }
    }
    if (path === "") {
      // Create a temporary directory
      this.path = mkdtempSync(join(os.tmpdir(), TMP_PREFIX));
      this.isTemp = true;
    } else {
      this.path = path;
      this.isTemp = false;
    }

    // Create a connection for this session. Each Session owns its OWN native
    // connection: the native registry allows N independent connections to the
    // same bound path (they share the one process-wide EmbeddedServer and its
    // data, but each carries its own query/parameter state, so same-path
    // sessions run in parallel without clobbering). A *different* data directory
    // while one is live is still rejected. The registry key is normalized to an
    // absolute path so e.g. "./data" and its absolute form bind the same server;
    // this.path is left as the caller passed it (public surface).
    // Extra argv entries for the engine, e.g. --async_load_databases=0 or
    // --config-file=... . They have to be given here rather than as SET
    // statements later: some are server configuration and not settings at all
    // (--config-file, --backups.allowed_path), and the ones that decide how
    // the data directory is loaded have already taken effect by the time a
    // query could run. The addon refuses --path, since the data directory is
    // the connection registry's key and comes from the first argument.
    let connectionArgs;
    if (opts && opts.connectionArgs != null) {
      if (!Array.isArray(opts.connectionArgs) ||
          opts.connectionArgs.some((a) => typeof a !== "string")) {
        throw new TypeError("Session: connectionArgs must be an array of strings");
      }
      connectionArgs = opts.connectionArgs;
    }
    try {
      const key = this.path ? resolvePath(this.path) : this.path;
      this._key = key; // normalized directory, for the teardown and removal bookkeeping
      this.connection = connectionArgs
        ? chdbNode.CreateConnection(key, connectionArgs)
        : chdbNode.CreateConnection(key);
    } catch (e) {
      if (this.isTemp) { try { this.#removeTempDir(); } catch (_) {} }
      throw asConnectionError(e);
    }
    if (!this.connection) {
      if (this.isTemp) { try { this.#removeTempDir(); } catch (_) {} }
      throw new ChdbConnectionError("Failed to create connection");
    }
    // A successful bind can evict the default connection. A rejected bind
    // leaves it alive, so keep its Arrow registration tokens in that case.
    defaultArrowGeneration++;
    retireArrowRegistrations(null);

    ensureExitHook();
    openSessions.add(this);
    if (opts && opts.installSignalHandlers) this.#installSignalHandlers();
  }

  /** True while the native connection is live (i.e. not yet closed). */
  get open() {
    return !this.#closed && this.connection != null;
  }

  query(query, format = "CSV") {
    if (!query) return "";
    if (!this.connection) {
      throw new ChdbClosedError("No active connection available");
    }
    try {
      return chdbNode.QueryWithConnection(this.connection, query, format);
    } catch (e) {
      throw asQueryError(e);
    }
  }

  // Session.queryBind binds {name:Type} placeholders against this session's
  // connection using server-side parameter binding. (The earlier binding had no
  // working session implementation here — it unconditionally threw; this makes
  // it functional. Standalone queryBind() behaves the same way.)
  queryBind(query, args = {}, format = "CSV") {
    if (!query) return "";
    if (!this.connection) {
      throw new ChdbClosedError("No active connection available");
    }
    const bound = formatParams(args); // may throw a typed ChdbBindError
    try {
      return chdbNode.QueryWithParamsConnection(this.connection, query, format, bound);
    } catch (e) {
      throw asQueryError(e);
    }
  }

  // v3 async (non-blocking) session query. opts: { format?, signal?, timeout? }
  queryAsync(query, opts = {}) {
    if (!this.connection) return Promise.reject(new ChdbClosedError("No active connection available"));
    if (!query) return Promise.resolve(emptyResult());
    const { sql, format } = prepArrow(query, opts, "CSV");
    return withAbortTimeout(chdbNode.QueryAsyncConnection(this.connection, sql, format), opts);
  }

  // Direct C Data result, not Arrow IPC. The native worker copies each C
  // buffer before releasing its stream; JS then constructs an apache-arrow
  // Table from those owned bytes. Keep the native promise tracked through
  // completion so close() cannot tear down the connection mid-query.
  queryArrow(query, opts = {}) {
    if (!this.connection) return Promise.reject(new ChdbClosedError("No active connection available"));
    if (!query) return Promise.reject(new ChdbStreamError("queryArrow requires a non-empty query"));
    if (opts.signal && opts.signal.aborted) return Promise.reject(new ChdbAbortError('Arrow query aborted'));
    try { _assertArrowCore(); } catch (e) { return Promise.reject(e); }
    let native;
    try { native = chdbNode.QueryArrowAsync(this.connection, query, opts); }
    catch (e) { return Promise.reject(e); }
    return withArrowAbort(native.then((raw) => arrowTableFromDirect(raw), (e) => { throw asQueryError(e); }), opts.signal);
  }

  queryArrowStream(query, opts = {}) {
    return this.#startArrowStream(query, opts);
  }

  queryArrowStreamBind(query, params = {}, opts = {}) {
    return this.#startArrowStream(query, opts, formatParams(params));
  }

  async queryArrowBind(query, params = {}, opts = {}) {
    const reader = this.queryArrowStreamBind(query, params, opts);
    const batches = [];
    for await (const batch of reader) batches.push(batch);
    const arrow = require('apache-arrow');
    return new arrow.Table(reader.schema, batches);
  }

  #startArrowStream(query, opts, bound) {
    if (!this.connection) throw new ChdbClosedError("No active connection available");
    if (!query) throw new ChdbStreamError("queryArrowStream requires a non-empty query");
    if (opts.signal && opts.signal.aborted) throw new ChdbAbortError('Arrow stream aborted');
    _assertArrowCore();
    if (this._activeStream && !this._activeStream.closed) {
      throw new ChdbStreamError("a stream is already active on this session; finish or cancel it first");
    }
    let handle;
    try { handle = chdbNode.StartArrowStream(this.connection, query, opts, bound); }
    catch (e) { throw asQueryError(e); }
    const stream = new ChdbArrowReader(handle, opts.signal);
    this._activeStream = stream;
    return stream;
  }

  queryBindAsync(query, params = {}, opts = {}) {
    if (!this.connection) return Promise.reject(new ChdbClosedError("No active connection available"));
    if (!query) return Promise.resolve(emptyResult());
    const { sql, format } = prepArrow(query, opts, "CSV");
    let bound;
    try { bound = formatParams(params); } catch (e) { return Promise.reject(e); }
    return runExclusiveParam(globalParamChain, () => chdbNode.QueryAsyncConnection(this.connection, sql, format, bound), opts);
  }

  // Scalar functions are process-wide, not tied to this session: registering
  // only borrows its connection, and dropping needs none, so this drops a
  // function whichever connection registered it.
  registerScalarFunction(definition) {
    if (!this.connection) throw new ChdbClosedError("No active connection available");
    registerScalarFunctionOn(this.connection, definition);
  }

  dropScalarFunction(name) {
    dropScalarFunction(name);
  }

  // v3 insert. Same dispatch as the standalone insert(): row arrays -> inline
  // VALUES; raw bytes + format -> passthrough; stream + format -> backpressured
  // stream insert. Executed async; never reads stdin (closes #26).
  insert(opts) {
    if (!this.connection) return Promise.reject(new ChdbClosedError("No active connection available"));
    return dispatchInsert(
      (sql) => chdbNode.QueryAsyncConnection(this.connection, sql, "CSV"),
      (prefix, buf, countLines) => chdbNode.InsertRawAsyncConnection(this.connection, prefix, buf, countLines),
      opts || {});
  }

  // v3 streaming. opts: { format?='JSONEachRow', signal? }. Returns a
  // ChdbQueryStream (AsyncIterable). Only one stream may be active per session
  // at a time (one streaming cursor per connection); other sessions stream in
  // parallel on their own connections.
  queryStream(sql, opts = {}) {
    return this.#startStream(sql, opts, undefined);
  }

  // v3 streaming with server-side parameter binding. Same contract as
  // queryStream, but {name:Type} placeholders are bound from `params` by the
  // engine (chdb_stream_query_with_params_n) — values never enter the SQL text,
  // so a streamed read is as injection-safe as queryBindAsync. Throws a typed
  // ChdbBindError synchronously on a bad param value.
  queryStreamBind(sql, params = {}, opts = {}) {
    return this.#startStream(sql, opts, formatParams(params));
  }

  // Shared stream starter. `bound` is undefined for the param-less path or a
  // pre-formatted { name: literal } map for the bound path.
  #startStream(sql, opts, bound) {
    if (!this.connection) throw new ChdbClosedError("No active connection available");
    if (!sql) throw new ChdbStreamError("queryStream requires a non-empty query");
    if (this._activeStream && !this._activeStream.closed) {
      throw new ChdbStreamError("a stream is already active on this session; finish or cancel it first");
    }
    const prep = prepArrow(sql, opts, "JSONEachRow");
    let handle;
    try {
      handle = bound === undefined
        ? chdbNode.StreamQuery(this.connection, prep.sql, prep.format)
        : chdbNode.StreamQuery(this.connection, prep.sql, prep.format, bound);
    } catch (e) {
      throw asQueryError(e);
    }
    const stream = new ChdbQueryStream(handle, prep.format, opts.signal);
    this._activeStream = stream;
    return stream;
  }

  // close(): release the connection and (for temp sessions) remove the temp
  // dir. Idempotent, and throws only from inside a scalar function.
  close() {
    if (this.#closed) return;
    // Everything below swallows what the addon throws, so a refusal from inside
    // a scalar function would leave this session closed and its connection
    // open: the engine would keep its data directory bound for good. Refused
    // first instead, the session stays usable and closes once that returns.
    assertOutsideScalarFunction();
    this.#closed = true;
    openSessions.delete(this);
    // Deregister the opt-in signal handler so its closure (which retains `this`)
    // is released and the listeners don't accumulate across many short-lived
    // sessions when no signal ever fires.
    if (this.#signalHandler) {
      for (const sig of SESSION_SIGNALS) process.removeListener(sig, this.#signalHandler);
      this.#signalHandler = null;
    }
    // Release a stream still open on this connection before the connection goes.
    // Its handle points into the connection, so the stream's own finally would
    // later call StreamCancel against a connection that no longer exists. Doing
    // it here also orders the two teardowns correctly: a cancel that has to wait
    // for an in-flight fetch registers that wait in pendingNativeOps, which the
    // deferral below then waits for, so the stream handle is always destroyed
    // before the connection it lives in.
    if (this._activeStream && !this._activeStream.closed) {
      try { this._activeStream.cancel(); } catch (_) { /* best effort */ }
    }
    this._activeStream = null;
    const conn = this.connection;
    const key = this._key;
    this.connection = null;
    const teardown = () => {
      retireArrowRegistrations(conn);
      if (conn) { try { chdbNode.CloseConnection(conn); } catch (_) { /* best effort */ } }
    };
    const removeDir = () => {
      if (this.isTemp) removeWhenClosed(key, () => this.#removeTempDir());
      else runPendingRemoval(key);
    };
    // Destroying the native connection while an op is still running on it aborts
    // the engine for the rest of the process. abort/timeout settle the JS promise
    // early but leave the native computation running (no interrupt in the C ABI),
    // so close() may land mid-flight. When ops are still pending, defer teardown
    // until they drain rather than racing them. _drainPendingOps() awaits these
    // deferred closes too, so a new session is never created before the prior
    // connection is fully released.
    const hasArrowSources = [...arrowRegistrations.values()].some((entry) => entry.connection === conn);
    if (conn && (pendingNativeOps.size > 0 || (hasArrowSources && activeStreams.size > 0))) {
      addPendingTeardown(key);
      // Removed in the same tick as the teardown it guards, not in a later
      // .finally: the entry exists to answer "is this connection still alive",
      // and a caller that resumes between the two would be told yes about a
      // connection that is already gone.
      const deferred = Promise.allSettled([...pendingNativeOps]).then(() => new Promise((resolve) => {
        const finish = () => {
          try { teardown(); } finally { removePendingTeardown(key); removeDir(); resolve(); }
        };
        if (hasArrowSources) whenArrowIdle(finish);
        else finish();
      }));
      pendingNativeOps.add(deferred);
      deferred.finally(() => pendingNativeOps.delete(deferred));
    } else {
      teardown();
      removeDir();
    }
  }

  // v2 alias for close().
  cleanup() {
    this.close();
  }

  // `using` support (TS 5.2 / Node 20+).
  [Symbol.dispose]() {
    this.close();
  }

  // #30 cleanup safety gates: NEVER delete a non-temp (user) directory; only
  // delete a directory that resolves inside the real tmpdir AND carries the
  // chdb-node- prefix.
  #removeTempDir() {
    if (!this.isTemp) return; // gate 1: user-provided dirs are never deleted
    let real;
    let realTmp;
    try {
      real = realpathSync(this.path);
      realTmp = realpathSync(os.tmpdir());
    } catch (_) {
      return; // already removed / unreadable
    }
    // gate 2: resolve symlinks on BOTH sides before comparing. os.tmpdir() is a
    // symlink on macOS (/var -> /private/var), so a literal `real === this.path`
    // check would reject every legitimate temp dir; resolving both sides still
    // blocks a symlink that escapes the tmpdir.
    const inTmp = real.startsWith(realTmp + path.sep);
    const named = path.basename(real).startsWith(TMP_PREFIX);
    if (inTmp && named) {
      rmSync(real, REMOVE_TREE);
    } else {
      process.emitWarning(`chdb: refusing to delete ${real}: not a chdb-node temp dir`);
    }
  }

  // Opt-in only (default OFF — a library must not steal the user's signals).
  // NEVER calls process.exit; it only releases resources and lets the app
  // decide how to terminate. See the README for the recommended app pattern.
  #installSignalHandlers() {
    const handler = () => { try { this.close(); } catch (_) { /* best effort */ } };
    this.#signalHandler = handler;
    for (const sig of SESSION_SIGNALS) process.once(sig, handler);
  }
}

// Diagnostic version info. libchdb is probed via SELECT version();
// falls back to 'unknown' if a session is holding a different data directory
// than the standalone default would bind.
function version() {
  let libchdb = 'unknown';
  try {
    libchdb = query('SELECT version()', 'CSV').trim();
  } catch (_) {
    /* diagnostic only — never throws */
  }
  const pkg = require('./package.json');
  const napi = parseInt(process.versions.napi || '', 10);
  return {
    chdb: pkg.version,
    libchdb,
    platform: process.platform,
    arch: process.arch,
    napi: Number.isNaN(napi) ? undefined : napi,
  };
}

// Arrow C Data Interface — low-level binding and registration lifetime seam.
// The high-level helper lives in Layer 3 (`src/layer3/execute/arrow-input.ts`).
// The connection arg is `Session.connection` (the External returned by
// CreateConnection) or null for the process-wide default.
function _arrowRegisterColumns(connection, tableName, columns) {
  chdbNode.ArrowRegisterColumns(connection ?? null, tableName, columns);
  return recordArrowRegistration(connection, tableName);
}
function _arrowRegisterBatches(connection, tableName, batches) {
  _assertArrowCore();
  chdbNode.ArrowRegisterBatches(connection ?? null, tableName, batches);
  return recordArrowRegistration(connection, tableName);
}
function _arrowRegisterReader(connection, tableName, firstBatch) {
  _assertArrowCore();
  const handle = chdbNode.ArrowRegisterReader(connection, tableName, firstBatch);
  return { handle, token: recordArrowRegistration(connection, tableName) };
}
function _arrowPushReaderBatch(handle, batch) {
  return chdbNode.ArrowPushReaderBatch(handle, batch);
}
function _arrowFinishReader(handle, error) {
  return chdbNode.ArrowFinishReader(handle, error);
}
function _arrowCancelReader(handle) {
  return chdbNode.ArrowCancelReader(handle);
}
function recordArrowRegistration(connection, tableName) {
  const token = Symbol('arrow registration');
  arrowRegistrations.set(token, { connection: connection ?? null, tableName,
    generation: defaultArrowGeneration });
  return token;
}
function _arrowUnregister(connection, tableName, token, defer = true) {
  // Direct callers of this internal helper retain its original immediate
  // behavior; high-level handles pass their registration token so an old
  // handle cannot unregister a later registration using the same name.
  if (token === undefined) return chdbNode.ArrowUnregister(connection ?? null, tableName);
  const entry = arrowRegistrations.get(token);
  if (!entry) return true; // its connection was already closed/evicted
  if (entry.connection !== (connection ?? null) || entry.tableName !== tableName) {
    throw new TypeError('Arrow registration token does not match its connection and name');
  }
  if (entry.connection === null && entry.generation !== defaultArrowGeneration) {
    arrowRegistrations.delete(token);
    return true;
  }
  // release() below forgets the registration even when the addon refuses to
  // unregister it, as it does from inside a scalar function. The source could
  // then never be unregistered, so the refusal comes first, deferred or not.
  assertOutsideScalarFunction();
  if (arrowBusy() && !defer) {
    throw new Error('Cannot refresh an Arrow source while a query or stream is active');
  }
  const release = () => {
    if (arrowRegistrations.get(token) !== entry) return;
    try {
      chdbNode.ArrowUnregister(entry.connection, entry.tableName);
    } finally {
      arrowRegistrations.delete(token);
    }
  };
  if (!arrowBusy()) { release(); return true; }
  whenArrowIdle(() => {
    try { release(); } catch (e) {
      process.emitWarning(`chdb: deferred Arrow unregister failed: ${e.message}`);
    }
  });
  return false;
}

module.exports = {
  query, queryBind, queryAsync, queryBindAsync, insert,
  registerScalarFunction, dropScalarFunction,
  Session, version, drainPending,
  _closeAllSessions, _drainPendingOps,
  _removeWhenClosed: removeWhenClosed,
  _assertOutsideScalarFunction: assertOutsideScalarFunction,
  _whenOutsideScalarFunction: whenOutsideScalarFunction,
  _arrowRegisterColumns, _arrowRegisterBatches, _arrowRegisterReader,
  _assertArrowCore,
  _arrowPushReaderBatch, _arrowFinishReader, _arrowCancelReader, _arrowUnregister,
};

// Layer 3: the fluent, immutable query builder. It sits on Layer 1, a sibling of
// the pluggable Connection surface (`chdb/connection`). Required at the BOTTOM,
// after module.exports is populated, so the lazy Layer 1 accessor in dist/layer3
// sees a fully-formed export object. ChdbCompileError (the only net-new error)
// rides along via dist/layer3's own re-export.
const layer3 = require('./dist/layer3/index.js');
for (const name of Object.keys(layer3)) {
  if (module.exports[name] === undefined) module.exports[name] = layer3[name];
}
