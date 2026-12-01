# Arrow with chdb in Node.js

The direct Arrow APIs let you query in-memory Arrow data, read typed results,
and insert batches without Arrow IPC. They require chdb-core v26.11.0-rc.3
or newer; this release pins v26.11.2-rc.3 in its matching npm platform packages.

Arrow Inter-Process Communication (IPC) encodes data as a byte stream or file. The direct APIs here exchange in-memory Arrow buffers and batches with the native engine instead; they may still copy data while converting it. A `RecordBatch` is a typed group of columnar rows, and a reader supplies successive batches.

Install `chdb` and its optional peer:

```sh
npm install chdb apache-arrow
```

## Arrow documentation in this Node binding

| What you need | Where to look |
| --- | --- |
| Choose and use the direct Arrow input, output, or insert API | [Choose a path](#choose-a-path) and the examples below |
| Run an installed-package end-to-end example | [`scripts/smoke-arrow-e2e.mjs`](https://github.com/chdb-io/chdb-node/blob/v3.6.0/scripts/smoke-arrow-e2e.mjs) |
| Check supported types, ownership, and release validation | [v3.6.0 release validation](arrow-release-validation.md), [direct API tests](https://github.com/chdb-io/chdb-node/blob/v3.6.0/test/v3/arrow-direct.test.ts), and [reader tests](https://github.com/chdb-io/chdb-node/blob/v3.6.0/test/v3/layer3/arrow-reader.test.ts) |
| Understand native worker/isolate and queue design | [Native Arrow design](https://github.com/chdb-io/chdb-node/blob/v3.6.0/docs/design/native-arrow.md) |
| Use the older in-memory Arrow IPC result route | [`format: 'arrow'` + `toArrow()`](../README.md); this is distinct from the direct typed API below |
| Use Arrow Database Connectivity (ADBC) for standard results or bulk ingest | Use a verified ADBC client/driver pairing separately. General `BindStream` binds query parameters; it does not make an async iterable an arbitrary SQL `FROM` source. |

This page is the entry point for the Node binding; the linked smoke test, design, and conformance files serve different purposes and are not alternative user guides.

## Choose a path

| Task | API | Result |
| --- | --- | --- |
| Query an Arrow `Table` or `RecordBatch` | `registerArrowSource` + `arrowstream(name)` | SQL result in your chosen format |
| Feed batches as they arrive | `registerArrowReader` + `arrowstream(name)` | One-shot SQL source |
| Read a small typed result | `session.queryArrow(sql)` | `apache-arrow` `Table` |
| Read a large typed result | `session.queryArrowStream(sql)` | Async iterable of `RecordBatch` |
| Insert a table or a batch | `insertArrow(table, input, { session })` | Insert summary |
| Insert a batch iterable | `insertArrowReader(table, source, { session })` | Insert summary |

The existing `queryAsync(sql, { format: 'arrow' }).toArrow()` still uses Arrow
IPC. The direct APIs use Arrow C Data/C Stream instead; **direct is not an
end-to-end zero-copy guarantee**. chdb may copy input while converting columns,
and Node copies output buffers before releasing the native result.

## Query an in-memory Arrow table

```js
import { Session, registerArrowSource } from 'chdb'
import { Table, Int32, vectorFromArray } from 'apache-arrow'

const session = new Session()
const input = new Table({ id: vectorFromArray([1, 2, 3], new Int32()) })
const source = registerArrowSource(input, { session }) // unique, opaque name
try {
  const sql = `SELECT sum(id) FROM arrowstream('${source.name}')`
  console.log((await session.queryAsync(sql, { format: 'CSV' })).text()) // 6

  // A materialized source is consumed by a scan. Refresh only after the
  // previous query has completed, before using it in another query.
  source.refresh()
  console.log((await session.queryAsync(sql, { format: 'CSV' })).text()) // 6
} finally {
  source.close()
  session.close()
}
```

`registerArrowTable(name, input, { session })` is available when you need to
choose the name. Names are process-wide; prefer generated names unless you have
a reason to coordinate them. Close the registration after the last scan. If a
query or lazy stream is active, unregister and buffer release are deferred
until that scan finishes or is cancelled.
An Arrow `Table` with a non-empty schema and no batches is a valid zero-row
source; `insertArrow` likewise accepts it as a zero-row insert.

## Insert Arrow data

```js
import { Session, insertArrow, insertArrowReader } from 'chdb'
import { Table, Int32, vectorFromArray } from 'apache-arrow'

const session = new Session()
try {
  await session.queryAsync('CREATE TABLE events (id Int32) ENGINE=Memory')
  const input = new Table({ id: vectorFromArray([1, 2], new Int32()) })
  await insertArrow('events', input, { session })

  async function* batches() {
    yield new Table({ id: vectorFromArray([3], new Int32()) }).batches[0]
    yield new Table({ id: vectorFromArray([4], new Int32()) }).batches[0]
  }
  const summary = await insertArrowReader('events', batches(), { session })
  console.log(summary.rowsSubmitted) // 2; not a storage-side commit ledger
} finally {
  session.close()
}
```

Destination fields are matched by name, not table position. Both insert
functions unregister their temporary source on success or error. For a custom
SQL transform over an incoming reader, register it with
`await registerArrowReader(batches(), { session })`, query
`arrowstream(handle.name)` once, then `await handle.close()` in `finally`.
The native queue holds at most two batches not yet handed to
core; producing another waits for capacity. Core can retain delivered batches,
so this is not a bound on the entire query's memory. A cancelled producer
should cooperate with iterator `return()` to release its own resources.
Pass `{ session, signal }` to `registerArrowReader` or `insertArrowReader` to
cancel the native reader, including while waiting for its first batch. An
upstream iterator blocked inside `next()` cannot be forcibly interrupted;
the caller must arrange for it to cooperate with `return()` or its own signal.
An insert cancelled after it starts is not promised to roll back committed rows.
Use `queryAsync` or another async query API while a JS Arrow reader is
registered: synchronous `query`/`queryBind` on its connection are rejected
because blocking the event loop would prevent the producer from refilling
the queue.

## Read typed results

```js
import { Session } from 'chdb'

const session = new Session()
try {
  const small = await session.queryArrow('SELECT toInt32(number) AS id FROM numbers(3)')
  console.log(small.toArray().map(row => row.id)) // [0, 1, 2]

  const controller = new AbortController()
  const reader = session.queryArrowStream('SELECT toInt32(number) AS id FROM numbers(1000)',
    { signal: controller.signal })
  try {
    for await (const batch of reader) {
      console.log(batch.numRows)
      // Stop early if needed.
    }
  } finally {
    reader.cancel()
  }
} finally {
  session.close()
}
```

Use `queryArrowBind` and `queryArrowStreamBind` for server-side
`{name:Type}` parameters, for example
`await session.queryArrowBind('SELECT {id:Int32} AS id', { id: 7 })`.
All four direct output methods accept `signal`. A buffered `queryArrow` settles
early when aborted, but its native computation may still run to completion;
the Session defers teardown until it finishes. A streamed reader cancels its
native handle after any in-flight fetch completes. Neither behavior promises
transaction rollback.
For TypeScript return types without making the base `chdb` import require
`apache-arrow`, use the helpers from `chdb/arrow`.
Only one iterator may consume a given Arrow result reader at a time; cancel
it before closing its Session if you stop early.
Await earlier operations on the same Session before opening a direct Arrow
stream: its synchronous startup rejects a busy connection instead of blocking
the JS event loop.

## Limits and errors

- The direct path requires a loaded chdb-core >= v26.11.0-rc.3; an older
  binary raises `CHDB_ABI`. Installing `apache-arrow` alone does not upgrade
  the native platform package.
- Supported input includes primitive scalars, Boolean, UTF-8/Binary,
  Timestamp, Decimal128/256, slices, null bitmaps, and a single-chunk
  dictionary of UTF-8/Binary values with Int32/UInt32 indices. Nested input
  and multi-chunk dictionaries are rejected rather than silently converted.
- Direct input accepts Arrow objects and batch iterables, not an Arrow IPC
  byte stream from a file, `fetch()` response, or Node `Readable`. Decode IPC
  to batches with `apache-arrow` before using `registerArrowReader`; the
  existing Arrow IPC output path is separate.
- Supported output includes basic scalars, Timestamp, Decimal128/256, and
  LowCardinality UTF-8/Binary dictionaries. Options include
  `stringAsString`, `lowCardinalityAsDictionary`, and `unsupportedAsBinary`;
  without the latter, unmappable types fail rather than silently falling back
  to IPC. See [current release validation](arrow-release-validation.md).
- Keep each `Session` open until its scans and readers finish. Cancel a
  partially consumed output reader, close input registrations, and await
  input reader cleanup. Error paths release the native handles.
- Arrow source registrations are isolate-local. While one isolate owns a
  registration, another Node worker cannot open a Session; close the source
  before transferring work between isolates. The engine's registry names are
  process-wide, but a borrowed JS buffer cannot safely outlive its isolate.

For the thread and ownership model, see the [Node Arrow design](design/native-arrow.md).
