<img src="https://avatars.githubusercontent.com/u/132536224" width=130 />

[![npm version](https://badge.fury.io/js/chdb.svg)](https://badge.fury.io/js/chdb)

# chdb-node

[chDB](https://github.com/chdb-io/chdb) Node.js bindings — an in-process
ClickHouse engine for Node, Bun and Deno.

> **v3 (Layer 1) is in development.** The v2 `query` / `queryBind` / `Session`
> API is preserved (your v2 code keeps working); v3 adds async queries,
> server-side parameter binding, inserts, streaming, and Arrow output.

### Install

```bash
npm i chdb
```

Prebuilt native binaries ship as per-platform subpackages (`@chdb/lib-*`,
resolved via `optionalDependencies`) — no local compilation, no `node-gyp`, no
Python. Platforms: Linux x64/arm64 (glibc), macOS x64/arm64 and Windows x64.
Windows needs Windows 10 1607 or Windows Server 2016, or later, and a CPU with
AVX2; Node.js for ARM64 Windows is not supported.

### Usage

```javascript
const { query, queryAsync, insert, Session } = require("chdb"); // or: import { ... } from "chdb"

// Sync standalone query (v2-compatible, returns a string)
console.log(query("SELECT version(), 'Hello chDB'", "CSV"));

// Async query (non-blocking) -> ChdbResult (text() / json() / bytes() + metrics)
const r = await queryAsync("SELECT number FROM numbers(5)", { format: "JSONEachRow" });
console.log(r.rowsRead, r.elapsed);

// Server-side parameter binding (no SQL injection surface)
const { queryBind } = require("chdb");
console.log(queryBind("SELECT {n:UInt32} * 2 AS v", { n: 21 }, "CSV")); // 42

// Session: persistent/in-memory database
const session = new Session(); // temp dir; or new Session("./data")
session.query("CREATE TABLE t (id UInt32, name String) ENGINE = MergeTree() ORDER BY id");

// Insert (inline, async; never reads stdin)
await session.insert({ table: "t", values: [{ id: 1, name: "Alice" }, { id: 2, name: "Bob" }] });

// Streaming (chunk-by-chunk, no full buffering)
for await (const row of session.queryStream("SELECT * FROM t").rows()) {
  console.log(row);
}

// Arrow output (no serialization on your side)
const a = await session.queryAsync("SELECT * FROM t", { format: "arrow" });
const table = a.toArrow();   // requires the optional `apache-arrow` peer dep
// const bytes = a.bytes();  // raw Arrow IPC if you bring your own Arrow

session.close(); // (cleanup() is an alias; `using` is supported too)
```

Errors are typed (`ChdbSyntaxError`, `ChdbQueryError`, `ChdbConnectionError`,
`ChdbBindError`, `ChdbInsertError`, `ChdbStreamError`, `ChdbArrowError`,
`ChdbAbortError`, `ChdbTimeoutError`, …), each carrying `.code`, the ClickHouse
`.clickhouseCode`, and `.cause`.

### One data directory at a time

libchdb binds a single data directory per process, so opening a `Session` takes
the slot the stateless `query`/`queryAsync` calls were using and closes their
connection. A connection closed while an operation is still running on it aborts
the engine for the rest of the process, so `new Session()` refuses instead:

```js
const { queryAsync, Session, drainPending } = require("chdb");

const p = queryAsync("SELECT max(sipHash64(number)) FROM numbers(20000000)");
new Session();   // throws: 1 standalone operation is still running
await p;
new Session();   // fine
```

Awaiting your own promise is not always enough. An aborted or timed-out call
rejects immediately while the engine keeps computing, and `close()` returns
before the connection is really gone when an operation is still using it.
`drainPending()` waits for both:

```js
const ac = new AbortController();
const p = queryAsync("SELECT max(sipHash64(number)) FROM numbers(20000000)", {
  signal: ac.signal,
});
ac.abort();
await p.catch(() => {});   // rejected, but the engine is still computing
await drainPending();      // now the connection is actually free
const s = new Session("./data");
```

Moving between directories works the same way: after `session.close()`, wait with
`drainPending()` before opening one at a different path. Opening another session
at the *same* path needs no wait — those connections coexist by design.

The refusal is enforced in the addon, on a per-connection in-flight count, so
it holds for every entry point rather than only the ones that remember to
check. `chdb/durable`'s engine reaches the addon directly and gets the same
protection.

### Engine arguments at connect (`connectionArgs`)

Some of what an embedder needs cannot be a `SET`: `--config-file` is not a
setting, and the arguments deciding how a data directory loads have already
taken effect before the first query could run.

```js
const s = new Session("./data", {
  connectionArgs: [
    "--async_load_databases=0",         // load databases synchronously
    "--async_load_system_database=0",   // and the system tables too
    "--tables_loader_foreground_pool_size=4",
    "--restore_threads=1",
    "--output_format_json_quote_64bit_integers=1",
    "--config-file=/etc/my-chdb.xml",
  ],
});
```

Anything the engine accepts on a `clickhouse local` command line is passed
through verbatim. Two forms are refused: `--path`, since the data directory is
the connection registry's key and comes from the first argument, and anything
containing a NUL byte, which would truncate the argument at the C boundary and
let the next entry become its value.

**Behaviour change.** Earlier versions did not refuse — they closed the busy
connection, which usually aborted the engine and on macOS could leave a query
whose promise never settled. Code that opened a session without awaiting its
standalone queries now gets an error at the call site instead of a failure
somewhere later.

### Feature matrix

| Capability | Status |
| --- | --- |
| Stateless query (sync + async) | ✅ |
| Session (persistent / in-memory) | ✅ |
| Server-side parameter binding (`{name:Type}`) | ✅ |
| Insert (object / positional rows) | ✅ |
| Streaming results (`AsyncIterable`) | ✅ |
| Arrow IPC **output** (`format: 'arrow'` + `toArrow()`) | ✅ |
| AbortSignal / timeout | ✅ (single-shot is honest: rejects early; native runs to completion) |
| Direct Arrow **scan**, reader, typed results, and bulk insert | ✅ with the matching native package |
| Scalar functions written in JavaScript (`registerScalarFunction`) | ✅ needs chdb-core ≥ v26.11.2-rc.3 |
| Arrow zero-copy (M2, `{ zeroCopy: true }`) | ⏳ follow-up |
| chDB ↔ `@clickhouse/client` integration (`chdb/connection`, **experimental**) | ✅ |
| Durable V1 control plane (`chdb/durable`, **experimental**) | ✅ pure TS, engine injected |
| Default durable engine over the addon (`chdb/durable/node`) | ✅ |
| Remote object storage for durable (`chdb/durable/s3`) | ✅ verified on AWS S3 and MinIO; R2 untested |

See the [Arrow guide](docs/arrow.md) for examples, lifecycle rules, and the
difference between direct C Data/C Stream and the existing Arrow IPC path.
The direct APIs require chdb-core v26.11.0-rc.3 or newer. This release pins
v26.12.1-rc.1 and packages its native library for each supported platform.

### Scalar functions written in JavaScript

`registerScalarFunction` makes a JS function callable from SQL. It needs
chdb-core v26.11.2-rc.3 or newer; this release pins v26.12.1-rc.1. An older
libchdb still loads and runs everything else; registering then throws
`ChdbBinaryVersionMismatchError` (`CHDB_ABI`).

```js
const { query, registerScalarFunction, dropScalarFunction } = require("chdb");

// Called once per row, with one JS value per argument.
registerScalarFunction({
  name: "title_case",
  parameterTypes: ["String"],
  returnType: "String",
  rowFunction: (s) => s.replace(/\b\w/g, (c) => c.toUpperCase()),
});

// Called once per block of rows: columns[i][r] is argument i of row r.
registerScalarFunction({
  name: "weighted",
  parameterTypes: ["Float64", "Float64"],
  returnType: "Float64",
  batchFunction: ([prices, weights], rowCount) => prices.map((p, r) => p * weights[r]),
});

console.log(query(`
  SELECT title_case(name), weighted(price, quantity)
  FROM values('name String, price Float64, quantity Float64',
              ('green tea', 3.5, 2), ('black coffee', 4, 3))`, "CSV"));
// "Green Tea",7
// "Black Coffee",12

dropScalarFunction("title_case");
dropScalarFunction("weighted");
```

chDB calls a function once per block of rows, not once per row: a
`rowFunction` is looped over the block in JS, and a `batchFunction` gets the
whole block and returns one value per row. Either way a block crosses into JS
once.

| ClickHouse type | Argument arrives as | Result may be |
| --- | --- | --- |
| `Bool` | `boolean` | `boolean` |
| `Int8`, `Int16`, `Int32`, `UInt8`, `UInt16`, `UInt32`, `Float32`, `Float64` | `number` | `number`; for an integer type, a fraction or a value out of range fails the query |
| `Int64`, `UInt64` | `bigint` | `bigint`, or an integer `number` |
| `String`, `FixedString(N)` | `string`, or `Uint8Array` with `binaryStrings` | `string` or `Uint8Array`; a shorter `FixedString` is padded with NUL bytes |
| `Date`, `Date32`, `DateTime`, `DateTime64(P)` | `Date` | `Date` |
| NULL | `null` | `null`, for a `Nullable(...)` return type only |

`Nullable(...)` and `LowCardinality(...)` around a type mean the type inside.
Other types — `Decimal`, `UUID`, `Enum`, `Array`, `Tuple`, `Map`, 128/256-bit
integers and the rest — are not supported for now and are refused at
registration with a `TypeError` naming the type. An argument of another type
that converts without loss, such as an `Int32` for an `Int64`, arrives
converted. `numbers()` produces `UInt64`, which might not fit an `Int64`, so
cast it with `toInt64(number)`. A `FixedString(N)` argument keeps the NUL bytes
that pad it to N bytes.

A `Date` holds milliseconds: a `DateTime64` argument loses any digits beyond
them (rounded down), and a `DateTime` result, or a `DateTime64` one with fewer
than three digits, drops the milliseconds it cannot hold, toward 1970 for an
earlier time. Within the years 1 to 9999, a `Date` or `DateTime` result outside
the type's range is clamped to it, as `CAST` clamps it, while a `DateTime64`
result outside its range fails the query, such as one before 1677 or after
2262 for `DateTime64(9)`. A thrown error fails the query with the error's
message, as a `ChdbQueryError` with ClickHouse code 754, and so does a result
of the wrong type, `null` for a type that is not `Nullable`, or a `Promise`: a
function runs synchronously.

The options:

- **`specialHandling`**: by default, a row with a NULL argument yields NULL
  without calling the function, and the result type becomes `Nullable`. With
  `specialHandling: true` the function receives `null` and the return type is
  kept as declared.
- **`volatile`**: otherwise a function is assumed to return the same result for
  the same arguments within a query, so a call with constant arguments, or
  without any, can be evaluated once for every row. `volatile: true` evaluates
  it per row, as for a random or counter function.
- **`binaryStrings`**: `String` and `FixedString` arguments arrive as
  `Uint8Array` (Node `Buffer`) bytes instead of strings. Without it a `String`
  or `FixedString` that is not valid UTF-8 fails the query.

**Threads.** A function runs on the JS thread that registered it: the main
thread, or the `worker_threads` Worker. chDB calls it from several engine
threads at once and each block waits for that thread, so the function's own
work does not run in parallel. Every query API can call it — synchronous
`query`, `queryBind` and `Session.query`, and the async queries, inserts,
streams and Arrow readers. A synchronous call on the registering thread runs
the query on a helper thread while that thread serves its functions, so it
does not deadlock, not even behind an async query on the same connection that
uses them. While the thread is busy with something else, such as a long JS
loop or `Atomics.wait`, queries that need its functions wait for it. A
function cannot call chdb itself: a query, an insert, `session.close()`, a
stream's or a reader's `cancel()` and closing an Arrow source all throw
there, since the query that called it is waiting for it, and leave what they
would have closed open, to close once the function returns. An `AbortSignal`
aborted inside a function cancels its Arrow reader once the function has
returned.

**One registry per process.** Unlike DuckDB's per-connection functions, a
registered function is visible to every connection and `Session` in the
process, including ones opened later, and it survives closing all of them,
until `dropScalarFunction(name)`. A query already using a dropped function
finishes with it. The name must be free: a built-in function (in any case, for
case-insensitive ones), an aggregate function or another user-defined function
with that name makes registration fail. `session.registerScalarFunction(def)`
registers through that session's connection; the standalone
`registerScalarFunction` uses a connection already open, or else opens the
standalone default one as `query()` would, so in a Worker register through a
Session. A Worker's functions are dropped when it exits, and a query still
calling one fails. See the
[scalar function design](docs/design/scalar-functions.md) for the threading
and ownership model.

### chDB ↔ `@clickhouse/client` integration (`chdb/connection`, experimental)

> **Status**: this integration uses the experimental
> `createClient({ connection })` hook in `@clickhouse/client`
> ([clickhouse-js#879](https://github.com/ClickHouse/clickhouse-js/pull/879)
> merged; framing follow-up
> [#880](https://github.com/ClickHouse/clickhouse-js/pull/880) merged).
> Upstream considers this a deliberately narrow chDB-only hook — not a
> public plugin system — and the shape may change. We'll keep
> `chdb/connection` working against whatever the upstream hook evolves
> into.

For users coming from `@clickhouse/client`, chdb-node ships a
**Connection** implementation under the `chdb/connection` subpath that
plugs into `@clickhouse/client`'s `createClient({ connection })`
injection point (tracking issue:
[clickhouse-js#865](https://github.com/ClickHouse/clickhouse-js/issues/865)).

```ts
import { createChdbConnection } from 'chdb/connection'

const conn = createChdbConnection({ path: ':memory:' })
const r = await conn.query({ query: 'SELECT * FROM numbers(5)', format: 'JSONEachRow' })
let body = ''
for await (const chunk of r.stream) body += Buffer.from(chunk).toString('utf8')
console.log(JSON.parse(`[${body.trim().split('\n').join(',')}]`))
await conn.close()

// chDB-specific escape hatches (raw ChdbResult, raw insert, session info)
conn.chdb.queryAsync('SELECT 1', { format: 'arrow' })  // bytes/text/json/toArrow
conn.chdb.session.path                                 // bound on-disk path
```

See [docs/design/pluggable-connection.md](docs/design/pluggable-connection.md)
for the full design, the `Connection` interface, the `.chdb` extension
namespace, the `tests/clickhouse-js/skip_list.json` parity blacklist,
and the sync policy with `@clickhouse/client`.

### Remote-authoritative durability (`chdb/durable`, experimental)

> **Status**: implements chDB Durable V1 as specified in
> `CHDB_DURABLE_V1_CONTRACT.md` in the
> [chdb](https://github.com/chdb-io/chdb) repository, which is the source of
> truth for the protocol. The control plane is pure TypeScript and the engine
> is injected; Node callers get a default engine over this package's own addon
> from `chdb/durable/node`.
>
> Requires an engine exporting the durable ABI — currently `26.12.1-rc.1`.
> Compatibility is a floor rather than an equality: an object records
> `min_reader` and `backup_format`, and any engine at or above that floor opens
> it. An object written by `26.7.2-rc.2` stays readable on `26.7.3` and later.

`chdb/durable` makes an embedded chDB database recoverable on a *different*
machine: a full checkpoint plus a statement WAL in object storage, with a
single `head.json` updated by compare-and-swap under a fenced writer lease.

Importing `chdb/durable` loads **no native code** — not the addon, not
`libchdb`. The engine arrives as an `EngineAdapter`, which is what lets a Bun
process that already owns its own `dlopen(libchdb)` reuse the state machine
without a second engine in it. The companion `chdb/libchdb` subpath resolves
where the library *is* without opening it.

Node callers do not have to write that adapter: `chdb/durable/node` re-exports
the control plane plus one over this package's addon. Importing it loads no
native code either — the addon arrives when `open()` first builds an engine,
which is also where the ABI is checked, so a stale addon fails there naming
what is missing. Backup, restore and statement classification run on the libuv
pool, so a checkpoint of a large database neither freezes the event loop nor
starves the lease heartbeat. chdb-core binds one data path per process and each
object needs a private one, so a process holds one open durable object at a
time and no ordinary `Session` beside it — fan-out goes across worker
processes.

The local backend answers to both `file:` and `local:`, because a namespace URL
gets shared between services in different languages and Python spells it
`local:` while Go takes either.

Recovery on another machine needs the object to live somewhere neither machine
owns, so `chdb/durable/s3` provides an S3-compatible backend — AWS S3,
Cloudflare R2 and MinIO through one implementation. It sits behind its own
subpath, and `@aws-sdk/client-s3` is an optional peer dependency, so callers
who only use the local backend never install it.

```ts
import { DurableNamespace, nodeEngineFactory } from 'chdb/durable/node'
import 'chdb/durable/s3'   // registers the s3:// scheme

const ns = new DurableNamespace('s3://my-bucket/durable?region=eu-west-1', {
  engineFactory: nodeEngineFactory(),
})
const obj = await ns.open('orders', { database: 'default' })

const ticket = await obj.execute("INSERT INTO events VALUES (1, 'a')")
await obj.flushThrough(ticket)   // durability barrier; execute() alone is not one
await obj.checkpoint()
await obj.close()                // rejects if the final flush or lease release failed
```

Writes go through ClickHouse's own parser, not a regex: `execute()` takes
exactly one `MUTATING` statement that core can prove writes only inside this
object's database and embeds no credential, and `query()` takes exactly one
`READ_ONLY` statement. Method names are not the gate.

`obj.stats` gives a consistent snapshot for a status endpoint or log line —
lease generation, committed sequence, pending statements and bytes, last flush
and checkpoint times — with no credentials or SQL in it. `onRestoreProgress`
reports each phase of a recovery, so a slow restore is distinguishable from a
stuck one.

The conditional writes S3 needs are real preconditions on `PutObject`
(`If-None-Match: *` and `If-Match: <etag>`), never a HEAD followed by a PUT.
A provider counts as supported once it has passed
`test/durable/s3-backend.test.ts`, which is parameterised for exactly that.
AWS S3 and MinIO have; Cloudflare R2 has not been run yet.

See [docs/design/durable-control-plane.md](docs/design/durable-control-plane.md)
for the object layout, the lease and fencing rules, the ambiguous-commit
reconcile, both backends' compare-and-swap, and what V1 deliberately leaves
out.

### Design docs

- [Layered API design](docs/design/architecture.md): the Layer 1 / Layer 2 / Layer 3 architecture, package shape, and intended user-facing surfaces.
- [Layer 1 native binding reviewer guide](docs/design/layer1-native-binding.md): the PR #43 design and implementation map, organized by commit and review feedback.
- [chDB ↔ `@clickhouse/client` integration (experimental)](docs/design/pluggable-connection.md): the `chdb/connection` surface, the `Connection` interface chdb-node implements, the `.chdb` extension namespace, and the parity-test sync policy.
- [Durable V1 control plane (experimental)](docs/design/durable-control-plane.md): the `chdb/durable`, `chdb/durable/node` and `chdb/libchdb` subpaths, the `EngineAdapter` seam, lease/fencing/reconcile behaviour, and the V1 boundary.
- [Scalar functions](docs/design/scalar-functions.md): how blocks reach the JS thread that registered a function, why no entry point deadlocks, and who owns the Arrow buffers on each side.

### Runtimes

A single N-API binary serves **Node 18/20/22 + Bun + Deno**.

### Develop / build from source

```bash
npm install              # JS deps only (no compile-on-install)
npm run libchdb          # download libchdb for this platform
npm run build            # node-gyp build + fix loader path + tsc (dist)
npm run test:all         # v2 (mocha) + v3 (vitest)
npm run build:platform   # package this platform's @chdb/lib-* subpackage
```

On Windows run these in Git Bash, with Python 3.11 and the C++ workload of Visual
Studio 2022. Visual Studio 2026 also needs `npm install --no-save node-gyp@12`.
