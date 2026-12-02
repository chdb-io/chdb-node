# Node scalar functions: threads and ownership

`registerScalarFunction` hands chDB one C callback for every JS function. chDB
calls it once per block of rows, on its own threads and several at once, and
waits for each call; JS can run only on the thread of the environment that
registered the function (the main thread or a `worker_threads` Worker). The
addon therefore turns each call into a task on that environment's queue (a
`ScalarFunctionHost` in `lib/chdb_node.cpp`) and the engine thread waits until
the JS thread has run it. The block is the unit of that hop: the JS dispatcher
in `src/scalar-function.ts` decodes the block's Arrow buffers, loops over the
rows or calls the batch function, and encodes the results, so no call crosses
threads per row.

Time runs downward; columns are execution domains:

```mermaid
sequenceDiagram
    participant JS as JS thread (registering environment)
    participant Helper as helper thread
    participant Engine as chDB threads

    Note over JS,Engine: Async entry points: the event loop is free
    JS->>Engine: queryAsync / insert / stream or Arrow fetch (libuv worker)
    loop each block
      Engine->>JS: queue the block, wake the loop (thread-safe function)
      JS->>JS: decode, run the function, encode
      JS-->>Engine: result buffers; the engine thread continues
    end
    Engine-->>JS: the query settles

    Note over JS,Engine: Synchronous entry points: the JS thread waits inside the call
    JS->>Helper: query() / queryBind() / Session.query() / stream start or cancel / connect or close
    Helper->>Engine: the chDB call
    loop each block, while the call runs
      Engine->>JS: queue the block, notify the waiting JS thread
      JS->>JS: decode, run the function, encode
      JS-->>Engine: result buffers
    end
    Engine-->>Helper: the call returns
    Helper-->>JS: the JS thread stops serving and returns
```

## Why no entry point deadlocks

A deadlock needs a JS thread that waits for chDB while chDB waits for that same
thread. The addon keeps every JS thread that owns a function out of that
position:

- An async entry point never blocks the JS thread; its event loop runs the
  queue.
- A synchronous entry point that can wait for engine threads runs its chDB call
  on a helper thread (`callChdb`) whenever its environment owns a function chDB
  can still call, and the JS thread serves the queue until the call returns.
  The helper is kept between calls, so the engine sets up its per-thread state
  once rather than for every query.
  That covers the call's own query and anything it waits behind, such as an
  async query holding the same connection, a stream being cancelled, or a
  connection being closed. Two Workers can each run synchronous queries that
  call the other's functions, since each serves its own queue while it waits.
  An environment that owns no function calls chDB directly: nothing waits for
  its thread.
- No thread holds the connection registry's lock while it waits for a query.
  Closing a connection waits for whatever runs on it, and cancelling a stream
  for its query, so both happen after the registry has been updated and the
  lock released; the connection keeps its data directory bound until it is
  gone. Otherwise a thread that a function needs could block on that lock,
  just by starting a query, while the close waited for the function.
- A function's JS cannot call chDB at all: every export that reaches it refuses
  while a function runs, because it would wait for the query that is waiting
  for the function. A close or cancel in JS that marks itself done before its
  native call (`Session.close()`, a stream's or a reader's `cancel()`, closing
  an Arrow source) asks first, so a refusal leaves it open rather than marked
  closed over a live connection; an abort fired inside a function cancels its
  reader once the function has returned.
- A call never waits for a thread that will not serve it. When a Worker exits,
  its queue fails every waiting call and its functions are dropped; at process
  exit (`'exit'`, then the atexit backstop) the same happens before any
  connection is closed or the engine stopped, and the backstop lets a
  synchronous call still on a helper thread finish with its connection first;
  a call that arrives on the JS thread itself, or while the helper thread could
  not be started, fails at once.

What remains is a JS thread blocked by something else: a long JS loop or
`Atomics.wait` delays the queries that need its functions until it returns.

## Ownership

- **Arguments.** chDB owns the argument struct array during the call. The
  addon copies each child's buffers (validity, values, offsets and data,
  rebased to bit and row 0) into new ArrayBuffers before any JS runs, so
  nothing JS keeps — a binary string view, say — points into chDB's memory once
  the callback returns. chDB checks a `String` argument's UTF-8; a
  `FixedString` arrives as raw bytes, so the dispatcher checks it instead.
- **Results.** The dispatcher returns typed arrays. The addon checks their
  sizes against the row count and copies them into a block that the result
  `ArrowArray` owns; its release callback frees it on whichever thread chDB
  releases the array. Numbers go back as Float64, so chDB's accurate cast
  refuses a fraction or an out-of-range integer instead of wrapping it; 64-bit
  integers, timestamps and dates keep exact types.
- **The function.** A successful registration gives chDB a `ScalarFunction`
  holding a reference to the dispatcher. chDB calls destroy once nothing uses
  the function anymore, on any thread and possibly inside another chDB call, so
  destroy only queues the reference for its own JS thread to delete, or leaks
  it if that environment is gone. A failed registration keeps everything with
  the addon.
- **Errors.** Neither a JS exception nor a C++ exception reaches chDB. The
  dispatcher returns a message instead of throwing, and the callback writes it
  into chDB's error buffer, cut on a UTF-8 boundary. The per-block path uses
  N-API directly, because node-addon-api turns an N-API call failing during a
  Worker's termination into a fatal error.

## Finding the ABI

`chdb_create_scalar_function` and `chdb_drop_scalar_function` are looked up at
run time with `dladdr` and `dlsym` in the libchdb that provides `chdb_connect`,
and their options struct is mirrored in the addon. The addon therefore builds
against an older `chdb.h` and loads against an older libchdb, where
`ScalarFunctionsAvailable()` is false and the JS layer reports `CHDB_ABI`.
