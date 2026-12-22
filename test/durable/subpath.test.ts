/**
 * Packaging guarantees for the durable subpaths.
 *
 * The assertion that matters is the first one: importing `chdb/durable` must
 * not load native code. It is checked in a child process with `process.dlopen`
 * replaced by a throw, because that is the only check that cannot pass by
 * accident — a spy on the loader module would miss a transitive require, and
 * an assertion inside this process would already be running alongside whatever
 * the rest of the suite loaded.
 */

import { describe, expect, it } from 'vitest'
import { execFileSync } from 'child_process'
import { existsSync, mkdtempSync, writeFileSync } from 'fs'
import { mkdtemp, mkdir, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

import { resolveLibchdb, tryResolveLibchdb } from '../../src/libchdb/index'

const DIST = resolve(__dirname, '..', '..', 'dist')
const built = existsSync(join(DIST, 'durable', 'index.js'))
const WINDOWS = process.platform === 'win32'

function runNode(source: string): string {
  return execFileSync(process.execPath, ['-e', source], {
    encoding: 'utf8',
    cwd: resolve(__dirname, '..', '..'),
  }).trim()
}

describe.skipIf(!built)('subpath imports', () => {
  it('loads chdb/durable without loading any native addon', () => {
    const out = runNode(`
      process.dlopen = () => { throw new Error('durable subpath loaded native code') }
      const d = require('./dist/durable/index.js')
      if (typeof d.DurableNamespace !== 'function') throw new Error('missing DurableNamespace')
      const native = Object.keys(require.cache).filter(p => p.endsWith('.node'))
      if (native.length) throw new Error('native modules loaded: ' + native.join(','))
      console.log('clean')
    `)
    expect(out).toBe('clean')
  })

  it('loads chdb/libchdb without loading any native addon', () => {
    const out = runNode(`
      process.dlopen = () => { throw new Error('libchdb subpath loaded native code') }
      const l = require('./dist/libchdb/index.js')
      if (typeof l.resolveLibchdb !== 'function') throw new Error('missing resolveLibchdb')
      const native = Object.keys(require.cache).filter(p => p.endsWith('.node'))
      if (native.length) throw new Error('native modules loaded: ' + native.join(','))
      console.log('clean')
    `)
    expect(out).toBe('clean')
  })

  it('loads chdb/durable/node without loading any native addon', () => {
    // The subpath that owns the engine still must not load it at import: the
    // addon arrives when open() first builds one. Calling the factory is part
    // of the check, since it is the step a caller performs before any open and
    // the one most likely to acquire the addon by accident.
    const out = runNode(`
      process.dlopen = () => { throw new Error('durable/node subpath loaded native code') }
      const m = require('./dist/durable/node.js')
      if (typeof m.DurableNamespace !== 'function') throw new Error('missing DurableNamespace')
      if (typeof m.nodeEngineFactory !== 'function') throw new Error('missing nodeEngineFactory')
      m.nodeEngineFactory({ extraArgs: ['--max_threads=2'] })
      const native = Object.keys(require.cache).filter(p => p.endsWith('.node'))
      if (native.length) throw new Error('native modules loaded: ' + native.join(','))
      console.log('clean')
    `)
    expect(out).toBe('clean')
  })

  it('loads chdb/durable/node without native code under ESM too', () => {
    const out = runNode(`
      process.dlopen = () => { throw new Error('durable/node subpath loaded native code') }
      import('./dist/durable/node.js').then(m => {
        if (typeof m.DurableNamespace !== 'function') throw new Error('no DurableNamespace')
        if (typeof m.nodeEngineFactory !== 'function') throw new Error('no nodeEngineFactory')
        m.nodeEngineFactory()
        console.log('clean')
      }).catch(e => { console.error(e); process.exit(1) })
    `)
    expect(out).toBe('clean')
  })

  it('exposes named exports to ESM importers', () => {
    const out = runNode(`
      import('./dist/durable/index.js').then(m => {
        if (typeof m.DurableNamespace !== 'function') throw new Error('no named export')
        if (m.QueryClass.MutatingGlobal !== 2) throw new Error('enum mismatch')
        console.log('clean')
      }).catch(e => { console.error(e); process.exit(1) })
    `)
    expect(out).toBe('clean')
  })

  it('does not pull the AWS SDK into a plain chdb/durable import', () => {
    // The S3 backend lives behind its own subpath precisely so this stays
    // true. If it ever gets imported from the barrel, every durable user
    // starts paying for an SDK they may not use.
    const out = runNode(`
      require('./dist/durable/index.js')
      const aws = Object.keys(require.cache).filter(p => p.includes('@aws-sdk') || p.includes('@smithy'))
      if (aws.length) throw new Error('AWS SDK loaded: ' + aws.length + ' modules')
      console.log('clean')
    `)
    expect(out).toBe('clean')
  })

  it('registers the s3 scheme when its subpath is imported', () => {
    const out = runNode(`
      require('./dist/durable/backends/s3.js')
      const { DurableNamespace } = require('./dist/durable/index.js')
      new DurableNamespace('s3://b/p?region=us-east-1', { engineFactory: () => ({}) })
      console.log('clean')
    `)
    expect(out).toBe('clean')
  })

  it('names the missing import when an s3 URL is used without it', () => {
    // "No backend for s3" while the S3 backend sits in the same package is a
    // confusing five minutes; the error should end it.
    const out = runNode(`
      const { DurableNamespace } = require('./dist/durable/index.js')
      try {
        new DurableNamespace('s3://b/p', { engineFactory: () => ({}) })
        throw new Error('should have thrown')
      } catch (e) { console.log(e.message) }
    `)
    expect(out).toContain("chdb/durable/s3")
  })

  it('loads chdb/durable/s3 even without the AWS SDK, and says what to install', () => {
    // The SDK is an optional peer dependency, so a caller using only the local
    // backend does not pay for it. That makes "I do want S3 and forgot to
    // install it" a real path, and a static import made it a bare
    // `Cannot find module '@aws-sdk/client-s3'` from a file the caller has
    // never heard of. Checked in a child process with the module resolution
    // broken, since the SDK is installed in this tree.
    const out = runNode(`
      const Module = require('module')
      const real = Module._resolveFilename
      Module._resolveFilename = function (request, ...rest) {
        if (request === '@aws-sdk/client-s3') {
          const e = new Error("Cannot find module '@aws-sdk/client-s3'")
          e.code = 'MODULE_NOT_FOUND'
          throw e
        }
        return real.call(this, request, ...rest)
      }
      // The module itself still loads, and still registers the scheme.
      const s3 = require('./dist/durable/backends/s3.js')
      if (typeof s3.S3DurableBackend !== 'function') throw new Error('no S3DurableBackend')
      const { DurableNamespace } = require('./dist/durable/index.js')
      new DurableNamespace('s3://b/p?region=us-east-1', { engineFactory: () => ({}) })
      // Only constructing a backend reaches the SDK.
      try {
        new s3.S3DurableBackend({ bucket: 'b', prefix: 'p' })
        throw new Error('expected a missing-dependency failure')
      } catch (e) {
        if (!e.message.includes('@aws-sdk/client-s3')) throw new Error('unhelpful: ' + e.message)
        if (!e.message.includes('npm install')) throw new Error('no fix given: ' + e.message)
        console.log('clean')
      }
    `)
    expect(out).toBe('clean')
  })

  it('declares every durable subpath in package.json exports', () => {
    const pkg = require('../../package.json') as { exports: Record<string, unknown> }
    expect(pkg.exports['./durable']).toBeDefined()
    expect(pkg.exports['./libchdb']).toBeDefined()
    expect(pkg.exports['./durable/s3']).toBeDefined()
    expect(pkg.exports['./durable/node']).toBeDefined()
  })

  it('points each of them at a file the build produced', () => {
    // The addon adapter's subpath name and its file name deliberately differ
    // (`./durable/node` -> `dist/durable/adapters/chdb-node.js`), so a typo
    // here would only surface as a caller's failed import.
    const pkg = require('../../package.json') as {
      exports: Record<string, { require?: string }>
    }
    for (const sub of ['./durable', './durable/s3', './durable/node', './libchdb']) {
      const target = pkg.exports[sub]?.require
      expect(target, sub).toBeDefined()
      expect(existsSync(resolve(__dirname, '..', '..', target as string)), target).toBe(true)
    }
  })
})

describe('libchdb resolution', () => {
  it('honours an explicit CHDB_LIBCHDB_PATH', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'libchdb-'))
    const file = join(dir, 'libchdb.so')
    await writeFile(file, 'not really a library')
    const found = resolveLibchdb({ env: { CHDB_LIBCHDB_PATH: file } })
    expect(found).toEqual({ path: file, source: 'env-file' })
  })

  it('fails loudly when the explicit override is wrong, rather than falling through', () => {
    // Silently using a different library than the operator named is how a
    // process ends up running an engine nobody chose.
    expect(() => resolveLibchdb({ env: { CHDB_LIBCHDB_PATH: '/nope/libchdb.so' } })).toThrow(
      /CHDB_LIBCHDB_PATH/,
    )
  })

  it('searches a directory given by CHDB_LIBCHDB_DIR', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'libchdb-'))
    await writeFile(join(dir, WINDOWS ? 'libchdb.dll' : 'libchdb.dylib'), 'x')
    expect(resolveLibchdb({ env: { CHDB_LIBCHDB_DIR: dir } }).source).toBe('env-dir')
  })

  it('searches caller-supplied directories before the built-in candidates', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'libchdb-'))
    await mkdir(join(dir, 'nested'))
    await writeFile(join(dir, 'nested', WINDOWS ? 'libchdb.dll' : 'libchdb.so'), 'x')
    const found = resolveLibchdb({ env: {}, extraDirs: [join(dir, 'nested')] })
    expect(found.source).toBe('extra-dir')
  })

  it('reports nothing rather than throwing from the try variant', () => {
    const dir = mkdtempSync(join(tmpdir(), 'libchdb-'))
    writeFileSync(join(dir, 'unrelated'), 'x')
    expect(tryResolveLibchdb({ env: { CHDB_LIBCHDB_DIR: dir } })).toBeUndefined()
  })
})
