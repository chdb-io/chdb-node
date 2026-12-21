import { afterEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { Int32, Table, vectorFromArray } from 'apache-arrow'
import {
  Session, query, queryBind, queryAsync, queryBindAsync, drainPending,
  registerScalarFunction, dropScalarFunction, registerArrowSource, registerArrowReader,
} from '../../index.js'
import type { ScalarFunctionDefinition } from '../../index.js'
import { createChdbConnection } from '../../src/connection'
import { compareEngineVersions } from '../../src/durable/version'

const native = require('../../build/Release/chdb_node.node') as {
  EngineVersion(): string
  ScalarFunctionsAvailable(): boolean
  ScalarFunctionStats(): { live: number; released: number }
}

// The engine this suite runs against has to carry the scalar function ABI
// (chdb-core v26.11.2-rc.3 and later): a libchdb without it fails this file
// rather than skipping it. The old-engine CI job sets this to check the other
// side of the contract instead, that such an engine still loads and works.
const withoutAbi = process.env.CHDB_TEST_SCALAR_FUNCTION_ABI === 'absent'

const registered = new Set<string>()
function register(definition: ScalarFunctionDefinition, session?: Session): string {
  if (session) session.registerScalarFunction(definition)
  else registerScalarFunction(definition)
  registered.add(definition.name)
  return definition.name
}

// Registrations are process-wide, so each test drops what it registered.
afterEach(() => {
  for (const name of registered) {
    try { dropScalarFunction(name) } catch { /* the test dropped it itself */ }
  }
  registered.clear()
})

const csv = (sql: string) => query(sql, 'CSV').trim()
const lines = (sql: string) => csv(sql).split('\n')
const thrown = (fn: () => unknown): any => {
  try { fn() } catch (e) { return e }
  throw new Error('expected an error')
}

// A child process for what has to own a whole process: workers, and exits.
function runScript(script: string, timeout = 30_000) {
  const child = spawnSync(process.execPath, ['-e', script], { cwd: process.cwd(), encoding: 'utf8', timeout })
  expect(child.error).toBeUndefined()
  return child
}

describe.runIf(withoutAbi)('scalar functions against a libchdb without the ABI', () => {
  it('reports CHDB_ABI and leaves everything else working', () => {
    console.log(`scalar functions against libchdb ${native.EngineVersion()}`)
    expect(native.ScalarFunctionsAvailable()).toBe(false)
    const definition = { name: 'js_none', parameterTypes: [], returnType: 'Int64', rowFunction: () => 1n }
    for (const call of [() => registerScalarFunction(definition), () => dropScalarFunction('js_none')]) {
      expect(thrown(call)).toMatchObject({
        code: 'CHDB_ABI',
        message: expect.stringMatching(/need chdb-core v26\.11\.2-rc\.3 or later.*lacks the scalar function ABI/),
      })
    }
    expect(csv('SELECT 7')).toBe('7')
  })
})

describe.skipIf(withoutAbi)('scalar functions', () => {
  it('runs against a libchdb with the scalar function ABI', () => {
    const version = native.EngineVersion()
    console.log(`scalar functions against libchdb ${version}`)
    expect(compareEngineVersions(version, '26.11.2-rc.3')).toBeGreaterThanOrEqual(0)
    expect(native.ScalarFunctionsAvailable()).toBe(true)
  })

  describe('registration', () => {
    it('calls a row function from SQL', () => {
      register({ name: 'js_plus_one', parameterTypes: ['Int64'], returnType: 'Int64', rowFunction: (x: bigint) => x + 1n })
      expect(lines('SELECT js_plus_one(toInt64(number)) FROM numbers(3)')).toEqual(['1', '2', '3'])
      // An Int32 converts to the declared Int64; a UInt64 might not, so it is refused.
      expect(csv('SELECT js_plus_one(toInt32(-5)), toTypeName(js_plus_one(1))')).toBe('-4,"Int64"')
      expect(thrown(() => csv('SELECT js_plus_one(number) FROM numbers(1)')).message)
        .toMatch(/argument 1 is UInt64, which does not convert to the declared Int64/)
    })

    it('refuses malformed definitions with a TypeError', () => {
      const base = { name: 'js_bad', parameterTypes: ['Int64'], returnType: 'Int64' }
      for (const definition of [
        { ...base },
        { ...base, rowFunction: (x: unknown) => x, batchFunction: () => [] },
        { ...base, rowFunction: 5 },
        { ...base, name: '', rowFunction: (x: unknown) => x },
        { ...base, parameterTypes: 'Int64', rowFunction: (x: unknown) => x },
        { ...base, volatile: 'yes', rowFunction: (x: unknown) => x },
      ]) {
        expect(thrown(() => registerScalarFunction(definition as any))).toBeInstanceOf(TypeError)
      }
    })

    it('refuses types without a JS mapping, naming the type', () => {
      const live = native.ScalarFunctionStats().live
      for (const [parameterTypes, returnType, named] of [
        [['Array(Int64)'], 'Int64', 'Array(Int64)'],
        [['Int64'], 'Decimal(10, 2)', 'Decimal(10, 2)'],
        [['NotAType'], 'Int64', 'NotAType'],
        [['Int64', 'UUID'], 'Int64', 'UUID'],
      ] as const) {
        const error = thrown(() => registerScalarFunction({
          name: 'js_unsupported', parameterTypes, returnType, rowFunction: (x: unknown) => x,
        }))
        expect(error).toBeInstanceOf(TypeError)
        expect(error.message).toContain(`"${named}" is not supported by scalar functions`)
      }
      // A type the engine itself refuses fails there, with its message.
      expect(thrown(() => registerScalarFunction({
        name: 'js_unsupported', parameterTypes: ['DateTime64(12)'], returnType: 'Int64', rowFunction: () => 1n,
      }))).toMatchObject({ code: 'CHDB_QUERY', message: expect.stringMatching(/Scale 12 is too large/) })
      expect(native.ScalarFunctionStats().live).toBe(live)
    })

    it('refuses a name a built-in, an aggregate or another function has', () => {
      const live = native.ScalarFunctionStats().live
      register({ name: 'js_taken', parameterTypes: ['Int64'], returnType: 'Int64', rowFunction: (x: bigint) => x })
      for (const [name, message] of [
        ['plus', 'a built-in function with that name already exists'],
        ['LOWER', 'a built-in function with that name already exists'],
        ['sum', 'an aggregate function with that name already exists'],
        ['js_taken', 'is already registered'],
      ]) {
        const error = thrown(() => registerScalarFunction({
          name: name!, parameterTypes: ['Int64'], returnType: 'Int64', rowFunction: (x: bigint) => x,
        }))
        expect(error).toMatchObject({ code: 'CHDB_QUERY', clickhouseCode: 609 })
        expect(error.message).toContain(message)
      }
      // The failed registrations kept nothing.
      expect(native.ScalarFunctionStats().live).toBe(live + 1)
    })

    it('drops, refuses a second drop, and registers the name again', () => {
      register({ name: 'js_again', parameterTypes: ['Int64'], returnType: 'Int64', rowFunction: (x: bigint) => x + 1n })
      expect(csv('SELECT js_again(1)')).toBe('2')
      dropScalarFunction('js_again')
      expect(thrown(() => csv('SELECT js_again(1)'))).toMatchObject({ clickhouseCode: 46 })
      expect(thrown(() => dropScalarFunction('js_again')))
        .toMatchObject({ code: 'CHDB_QUERY', clickhouseCode: 46, message: expect.stringMatching(/is not registered/) })
      register({ name: 'js_again', parameterTypes: ['Int64'], returnType: 'Int64', rowFunction: (x: bigint) => x + 2n })
      expect(csv('SELECT js_again(1)')).toBe('3')
    })

    it('releases the JS function once chDB destroys it, after the queries using it', async () => {
      const before = native.ScalarFunctionStats()
      register({ name: 'js_released', parameterTypes: ['Int64'], returnType: 'Int64', rowFunction: (x: bigint) => x })
      expect(native.ScalarFunctionStats().live).toBe(before.live + 1)
      dropScalarFunction('js_released')
      // Nothing used it, so the drop destroyed it and its reference is gone.
      expect(native.ScalarFunctionStats()).toEqual({ live: before.live, released: before.released + 1 })

      register({ name: 'js_in_use', parameterTypes: ['Int64'], returnType: 'Int64', rowFunction: (x: bigint) => x })
      let started!: () => void
      const running = new Promise<void>((resolve) => { started = resolve })
      register({
        name: 'js_signal', parameterTypes: ['Int64'], returnType: 'Int64',
        rowFunction: (x: bigint) => { started(); return x },
      })
      const pending = queryAsync(
        'SELECT sum(js_in_use(js_signal(toInt64(number)))) FROM numbers(2000000) SETTINGS max_block_size = 1000',
        { format: 'CSV' })
      await running
      dropScalarFunction('js_in_use')
      // A query already using it finishes with it, and only then is it
      // destroyed; the release reaches this thread through its event loop.
      expect((await pending).text().trim()).toBe('1999999000000')
      await expect.poll(() => native.ScalarFunctionStats()).toEqual({ live: before.live + 1, released: before.released + 2 })
    })

    it('counts a function from registration to release, and nothing for what fails', () => {
      const before = native.ScalarFunctionStats()
      const definition = { name: 'js_counted', parameterTypes: ['Int64'], returnType: 'Int64', rowFunction: (x: bigint) => x }
      register(definition)
      // A registration chDB refuses, or a drop of a name nobody registered, keeps and releases nothing.
      expect(() => registerScalarFunction(definition)).toThrow(/is already registered/)
      expect(() => dropScalarFunction('js_never_registered')).toThrow(/is not registered/)
      expect(native.ScalarFunctionStats()).toEqual({ live: before.live + 1, released: before.released })
      // Registered again, the name is a new function, and the dropped one is released.
      dropScalarFunction('js_counted')
      register({ ...definition, rowFunction: (x: bigint) => x + 1n })
      expect(csv('SELECT js_counted(1)')).toBe('2')
      expect(native.ScalarFunctionStats()).toEqual({ live: before.live + 1, released: before.released + 1 })
    })

    // --expose-gc comes from vitest.config.ts.
    it.skipIf(typeof global.gc !== 'function')('lets go of the JS function once it is dropped', async () => {
      // Registered from a helper, so that nothing but the registration holds it.
      const registerCollectable = () => {
        const rowFunction = (x: bigint) => x
        register({ name: 'js_collectable', parameterTypes: ['Int64'], returnType: 'Int64', rowFunction })
        expect(csv('SELECT js_collectable(3)')).toBe('3')
        return new WeakRef(rowFunction)
      }
      // A deref() keeps its target until the job ends, so collect in a job that has not called it yet.
      const collected = async (ref: WeakRef<object>, attempts: number) => {
        for (let i = 0; i < attempts; i++) {
          await new Promise((resolve) => setTimeout(resolve, 10))
          global.gc!()
          if (ref.deref() === undefined) return true
        }
        return false
      }
      const ref = registerCollectable()
      expect(await collected(ref, 3)).toBe(false)
      dropScalarFunction('js_collectable')
      expect(await collected(ref, 50)).toBe(true)
    })

    it('registers through a Session, process-wide, and outlives it', () => {
      const session = new Session()
      try {
        register({ name: 'js_session', parameterTypes: ['String'], returnType: 'String', rowFunction: (s: string) => s + '!' }, session)
        expect(session.query("SELECT js_session('a')", 'CSV').trim()).toBe('"a!"')
        const other = new Session(session.path)
        try {
          expect(other.query("SELECT js_session('b')", 'CSV').trim()).toBe('"b!"')
        } finally { other.close() }
      } finally { session.close() }
      // Closing every connection leaves it registered.
      expect(csv("SELECT js_session('c')")).toBe('"c!"')
      expect(thrown(() => session.registerScalarFunction({
        name: 'js_closed', parameterTypes: [], returnType: 'Int64', rowFunction: () => 1n,
      }))).toMatchObject({ code: 'CHDB_CLOSED' })
      // Dropping needs no connection, so a closed session still drops.
      session.dropScalarFunction('js_session')
      registered.delete('js_session')
      expect(thrown(() => csv("SELECT js_session('d')"))).toMatchObject({ clickhouseCode: 46 })
    })

    it('reports CHDB_ABI for a libchdb without the ABI', () => {
      const original = native.ScalarFunctionsAvailable
      native.ScalarFunctionsAvailable = () => false
      try {
        expect(thrown(() => registerScalarFunction({
          name: 'js_abi', parameterTypes: [], returnType: 'Int64', rowFunction: () => 1n,
        }))).toMatchObject({ code: 'CHDB_ABI', message: expect.stringContaining('v26.11.2-rc.3 or later') })
        expect(thrown(() => dropScalarFunction('js_abi'))).toMatchObject({ code: 'CHDB_ABI' })
      } finally { native.ScalarFunctionsAvailable = original }
    })

    it('reports CHDB_ABI for an addon from before scalar functions', () => {
      // What an installed @chdb/lib-* package built before this API exports.
      const addon = native as unknown as Record<string, unknown>
      const original = addon.RegisterScalarFunction
      addon.RegisterScalarFunction = undefined
      try {
        expect(thrown(() => registerScalarFunction({
          name: 'js_old_addon', parameterTypes: [], returnType: 'Int64', rowFunction: () => 1n,
        }))).toMatchObject({
          code: 'CHDB_ABI',
          message: 'This native addon predates scalar functions; install a @chdb/lib-* package built with them',
        })
      } finally { addon.RegisterScalarFunction = original }
    })

    it('checks the name dropScalarFunction takes before reaching the addon', () => {
      for (const name of [5, '', 'a\0b', undefined]) {
        const error = thrown(() => dropScalarFunction(name as string))
        expect(error).toBeInstanceOf(TypeError)
        expect(error.message).toBe('dropScalarFunction takes the name of a scalar function')
      }
    })
  })

  describe('values', () => {
    it('passes every supported argument type as its JS value', () => {
      const seen: unknown[][] = []
      register({
        name: 'js_arguments',
        parameterTypes: ['Bool', 'Int8', 'Int16', 'Int32', 'Int64', 'UInt8', 'UInt16', 'UInt32', 'UInt64', 'Float32',
          'Float64', 'String', 'FixedString(3)', 'Date', 'Date32', "DateTime('Asia/Shanghai')", "DateTime64(3, 'UTC')",
          "DateTime64(6, 'UTC')", "DateTime64(9, 'UTC')", 'LowCardinality(String)', 'Nullable(Int32)'],
        returnType: 'UInt8',
        rowFunction: (...args: unknown[]) => { seen.push(args); return 1 },
      })
      expect(csv(`SELECT js_arguments(true, toInt8(-1), toInt16(-2), toInt32(-3), toInt64(-4), toUInt8(5), toUInt16(6),
        toUInt32(7), toUInt64(18446744073709551615), toFloat32(1.5), 2.5, 'héllo', toFixedString('abc', 3),
        toDate('2024-02-29'), toDate32('1900-01-01'), toDateTime('2024-01-02 03:04:05', 'Asia/Shanghai'),
        toDateTime64('2024-01-02 03:04:05.678', 3, 'UTC'), toDateTime64('1969-12-31 23:59:59.999999', 6, 'UTC'),
        toDateTime64('2024-01-02 03:04:05.123456789', 9, 'UTC'), toLowCardinality('lc'), toInt32(8))`)).toBe('1')
      expect(seen).toHaveLength(1)
      const [args] = seen as [unknown[]]
      expect(args.slice(0, 13)).toEqual([true, -1, -2, -3, -4n, 5, 6, 7, 18446744073709551615n, 1.5, 2.5, 'héllo', 'abc'])
      expect((args.slice(13, 19) as Date[]).map((d) => d.toISOString())).toEqual([
        '2024-02-29T00:00:00.000Z', '1900-01-01T00:00:00.000Z',
        '2024-01-01T19:04:05.000Z', // 03:04:05 in Shanghai
        '2024-01-02T03:04:05.678Z',
        '1969-12-31T23:59:59.999Z', // sub-millisecond digits round down, before the epoch too
        '2024-01-02T03:04:05.123Z',
      ])
      expect(args.slice(19)).toEqual(['lc', 8])
    })

    it('passes strings as bytes with binaryStrings, and refuses invalid UTF-8 without', () => {
      register({
        name: 'js_bytes', parameterTypes: ['String', 'FixedString(2)'], returnType: 'String', binaryStrings: true,
        rowFunction: (s: Uint8Array, f: Uint8Array) => `${s instanceof Uint8Array}:${Buffer.from(s).toString('hex')}:${Buffer.from(f).toString('hex')}`,
      })
      expect(csv("SELECT js_bytes(unhex('FF00FF'), toFixedString('ab', 2))")).toBe('"true:ff00ff:6162"')
      register({ name: 'js_text', parameterTypes: ['String'], returnType: 'Int64', rowFunction: (s: string) => BigInt(s.length) })
      expect(thrown(() => csv("SELECT js_text(unhex('FF'))")).message)
        .toMatch(/not valid UTF-8.*CHDB_SCALAR_FUNCTION_BINARY_STRINGS/)
      // A FixedString keeps the NUL bytes that pad it, and is held to UTF-8 the same way.
      register({ name: 'js_fixed_text', parameterTypes: ['FixedString(3)'], returnType: 'String', rowFunction: (s: string) => JSON.stringify(s) })
      expect(csv("SELECT js_fixed_text(toFixedString('a', 3)), js_fixed_text(toFixedString('hé', 3))"))
        .toBe('"""a\\u0000\\u0000""","""hé"""')
      expect(thrown(() => csv("SELECT js_fixed_text(toFixedString(unhex('FF00FF'), 3))")).message)
        .toContain('argument 1 holds a FixedString that is not valid UTF-8; register the function with binaryStrings')
    })

    it('converts results back to every supported type', () => {
      const cases: Array<[string, () => unknown, string]> = [
        ['Bool', () => true, 'true,"Bool"'],
        ['Int8', () => -128, '-128,"Int8"'],
        ['UInt32', () => 4294967295, '4294967295,"UInt32"'],
        ['Int64', () => -(2n ** 63n), '-9223372036854775808,"Int64"'],
        ['Int64', () => 2 ** 53 + 2, '9007199254740994,"Int64"'],
        ['UInt64', () => 2n ** 64n - 1n, '18446744073709551615,"UInt64"'],
        ['Float32', () => 1 / 3, '0.33333334,"Float32"'],
        ['Float64', () => 0.1, '0.1,"Float64"'],
        ['String', () => 'héllo', '"héllo","String"'],
        ['String', () => new Uint8Array([0x68, 0x69]), '"hi","String"'],
        ['Date', () => new Date('2024-02-29T00:00:00Z'), '"2024-02-29","Date"'],
        ['Date32', () => new Date('1900-01-01T00:00:00Z'), '"1900-01-01","Date32"'],
        ["DateTime('UTC')", () => new Date('2024-01-02T03:04:05.678Z'), `"2024-01-02 03:04:05","DateTime('UTC')"`],
        ["DateTime64(3, 'Asia/Shanghai')", () => new Date('2024-01-02T03:04:05.678Z'),
          `"2024-01-02 11:04:05.678","DateTime64(3, 'Asia/Shanghai')"`],
        ['LowCardinality(String)', () => 'lc', '"lc","String"'],
      ]
      for (const [returnType, value, expected] of cases) {
        const name = register({ name: 'js_result', parameterTypes: [], returnType, rowFunction: value })
        expect(csv(`SELECT ${name}() AS v, toTypeName(v)`), returnType).toBe(expected)
        dropScalarFunction(name)
      }
      // A shorter string is padded; hex() because the synchronous path stops at a NUL.
      register({ name: 'js_fixed', parameterTypes: [], returnType: 'FixedString(4)', rowFunction: () => 'ab' })
      expect(csv('SELECT hex(js_fixed()), toTypeName(js_fixed())')).toBe('"61620000","FixedString(4)"')
    })

    it('returns NULL only for a Nullable return type', () => {
      register({
        name: 'js_maybe', parameterTypes: ['Int64'], returnType: 'Nullable(Int64)',
        rowFunction: (x: bigint) => (x % 2n === 0n ? null : x),
      })
      expect(lines('SELECT js_maybe(toInt64(number)) FROM numbers(4)')).toEqual(['\\N', '1', '\\N', '3'])
      register({ name: 'js_lc_null', parameterTypes: [], returnType: 'LowCardinality(Nullable(String))', rowFunction: () => null })
      expect(csv('SELECT js_lc_null() AS v, toTypeName(v)')).toBe('\\N,"Nullable(String)"')
      register({ name: 'js_never_null', parameterTypes: ['Int64'], returnType: 'Int64', rowFunction: () => null })
      expect(thrown(() => csv('SELECT js_never_null(1)')).message)
        .toContain('rowFunction returned null, but the return type Int64 is not Nullable')
      register({ name: 'js_undefined', parameterTypes: ['Int64'], returnType: 'Nullable(Int64)', rowFunction: () => undefined })
      expect(thrown(() => csv('SELECT js_undefined(1)')).message).toContain('rowFunction returned undefined')
    })

    it('fails a query on a result of the wrong type or out of range', () => {
      for (const [returnType, value, message] of [
        ['Int64', 'x', "returned 'x' (a string), but Int64 takes a bigint or an integer number"],
        ['Int64', 2n ** 63n, 'returned 9223372036854775808n (a bigint), but Int64 takes'],
        ['UInt64', -1n, 'returned -1n (a bigint), but UInt64 takes a non-negative bigint'],
        ['Int64', 1.5, 'returned 1.5 (a number), but Int64 takes'],
        ['String', 5, 'returned 5 (a number), but String takes a string or a Uint8Array'],
        ['Bool', 1, 'returned 1 (a number), but Bool takes a boolean'],
        ['Date', 'x', "returned 'x' (a string), but Date takes a valid Date"],
        ['Int64', Promise.resolve(1n), 'returned a Promise, but a scalar function has to return its value synchronously'],
        // Numbers go back as Float64 and chDB narrows them, refusing what does not fit.
        ['UInt8', 300, 'cannot be safely converted into type UInt8'],
        ['Int32', 2.5, 'cannot be safely converted into type Int32'],
        ['FixedString(1)', 'ab', 'String too long for type FixedString(1)'],
      ] as const) {
        const name = register({ name: 'js_wrong', parameterTypes: [], returnType, rowFunction: () => value })
        expect(thrown(() => csv(`SELECT ${name}()`)).message, `${returnType} from ${String(value)}`).toContain(message)
        dropScalarFunction(name)
      }
    })

    // What one call returning `value` as `returnType` comes out as, or its error.
    const handBack = (returnType: string, value: unknown) => {
      const name = register({ name: 'js_hand_back', parameterTypes: [], returnType, rowFunction: () => value })
      try {
        return csv(`SELECT ${name}()`)
      } catch (e) {
        return (e as Error).message
      } finally {
        dropScalarFunction(name)
      }
    }

    it('narrows a number to an 8- to 32-bit type only where it fits exactly', () => {
      for (const [returnType, value, expected] of [
        ['Int32', 2147483647, '2147483647'], ['Int32', -2147483648, '-2147483648'], ['UInt8', 255, '255'], ['Int8', -0, '0'],
        // A float type takes what it gets, and precision lost on the way is no error.
        ['Float32', NaN, 'nan'], ['Float64', -Infinity, '-inf'], ['Float32', 3.4e39, 'inf'],
      ] as const) {
        expect(handBack(returnType, value), `${returnType} from ${value}`).toBe(expected)
      }
      for (const [returnType, value] of [
        ['Int32', 2147483648], ['Int32', -2147483649], ['UInt32', -1], ['UInt32', 4294967296], ['UInt8', 256], ['Int16', 32767.5],
      ] as const) {
        expect(handBack(returnType, value), `${returnType} from ${value}`).toContain(`cannot be safely converted into type ${returnType}`)
      }
      for (const value of [NaN, Infinity]) {
        expect(handBack('Int32', value)).toContain('Unexpected inf or nan to integer conversion')
      }
    })

    it('truncates dates and times as CAST does, but fails one outside the range of the type', () => {
      for (const [returnType, iso, expected] of [
        // Digits a type cannot hold are dropped, toward 1970 for an earlier time.
        ["DateTime64(1, 'UTC')", '2024-01-02T03:04:05.678Z', '"2024-01-02 03:04:05.6"'],
        ["DateTime64(0, 'UTC')", '2024-01-02T03:04:05.678Z', '"2024-01-02 03:04:05"'],
        ["DateTime64(0, 'UTC')", '1969-12-31T23:59:59.999Z', '"1970-01-01 00:00:00"'],
        ['Date', '2024-02-29T23:59:59.999Z', '"2024-02-29"'],
      ] as const) {
        expect(handBack(returnType, new Date(iso)), `${returnType} from ${iso}`).toBe(expected)
      }
      // Nanoseconds in 64 bits reach from 1677 to 2262 only.
      for (const iso of ['1677-09-20T00:00:00Z', '2262-04-12T00:00:00Z']) {
        expect(handBack("DateTime64(9, 'UTC')", new Date(iso)), iso).toContain('cannot be safely converted into type DateTime64')
      }
      // Date and DateTime fail outside their ranges from chdb-core v26.12.0 on,
      // whose accurate cast checks them. Earlier engines clamp.
      const rangeChecked = compareEngineVersions(native.EngineVersion(), '26.12.0') >= 0
      for (const [returnType, iso, clamped] of [
        ['Date', '1960-01-01T00:00:00Z', '"1970-01-01"'],
        ['Date', '2200-01-01T00:00:00Z', '"2149-06-06"'],
        ["DateTime('UTC')", '1960-01-01T00:00:00Z', '"1970-01-01 00:00:00"'],
        ["DateTime('UTC')", '2200-01-01T00:00:00Z', '"2106-02-07 06:28:15"'],
      ] as const) {
        const result = handBack(returnType, new Date(iso))
        if (rangeChecked) {
          expect(result, `${returnType} from ${iso}`).toContain(`cannot be safely converted into type ${returnType.split('(')[0]}`)
        } else {
          expect(result, `${returnType} from ${iso}`).toBe(clamped)
        }
      }
    })

    it('takes any number of arguments, including none', () => {
      register({
        name: 'js_five', parameterTypes: ['Int32', 'Int32', 'Int32', 'Int32', 'Int32'], returnType: 'Int32',
        rowFunction: (...xs: number[]) => xs.reduce((a, b) => a + b, 0),
      })
      expect(lines('SELECT js_five(toInt32(1), toInt32(2), toInt32(3), toInt32(4), toInt32(number)) FROM numbers(3)'))
        .toEqual(['10', '11', '12'])
      register({ name: 'js_none', parameterTypes: [], returnType: 'String', rowFunction: () => 'none' })
      expect(csv('SELECT js_none()')).toBe('"none"')
    })

    it('reads a block split into several record batches', () => {
      let calls = 0
      register({
        name: 'js_length', parameterTypes: ['String'], returnType: 'Int64',
        batchFunction: ([strings], rows) => { calls++; return strings!.slice(0, rows).map((s) => BigInt((s as string).length)) },
      })
      expect(csv(`SELECT sum(js_length(repeat('x', 100 + number % 2))), count() FROM numbers(100000)
        SETTINGS output_format_arrow_max_record_batch_size_bytes = 65536, max_block_size = 65536, max_threads = 1`))
        .toBe('10050000,100000')
      expect(calls).toBeGreaterThan(4)
    })
  })

  describe('NULL handling and volatility', () => {
    it('skips rows with a NULL argument unless specialHandling is set', () => {
      let calls = 0
      register({ name: 'js_count', parameterTypes: ['Int64'], returnType: 'Int64', rowFunction: (x: bigint) => { calls++; return x } })
      expect(lines('SELECT js_count(if(number % 2 = 0, NULL, toInt64(number))) AS v, toTypeName(v) FROM numbers(4)'))
        .toEqual(['\\N,"Nullable(Int64)"', '1,"Nullable(Int64)"', '\\N,"Nullable(Int64)"', '3,"Nullable(Int64)"'])
      expect(calls).toBe(2)
      register({
        name: 'js_is_null', parameterTypes: ['String'], returnType: 'Bool', specialHandling: true,
        rowFunction: (s: string | null) => s === null,
      })
      expect(lines("SELECT js_is_null(if(number = 1, NULL, 'a')) AS v, toTypeName(v) FROM numbers(3)"))
        .toEqual(['false,"Bool"', 'true,"Bool"', 'false,"Bool"'])
      expect(csv('SELECT js_is_null(NULL)')).toBe('true')
    })

    it('evaluates a deterministic call without arguments once, and a volatile one per row', () => {
      let counter = 0n
      const next = () => ++counter
      register({ name: 'js_next', parameterTypes: [], returnType: 'Int64', rowFunction: next })
      register({ name: 'js_next_volatile', parameterTypes: [], returnType: 'Int64', volatile: true, rowFunction: next })
      expect(csv('SELECT count(DISTINCT js_next()), count(DISTINCT js_next_volatile()) FROM numbers(5)')).toBe('1,5')
    })

    it('applies all three options at once, and passes bytes through both ways', () => {
      let calls = 0
      register({
        name: 'js_all_options', parameterTypes: ['String'], returnType: 'String',
        volatile: true, specialHandling: true, binaryStrings: true,
        rowFunction: (s: Uint8Array | null) => `${s === null ? 'null' : `${s.constructor.name}:${Buffer.from(s).toString('hex')}`}#${++calls}`,
      })
      // Volatile: a constant argument is still evaluated for every row.
      expect(csv("SELECT count(DISTINCT js_all_options('ab')) FROM numbers(5)")).toBe('5')
      // Special NULL handling: a NULL reaches the function and the type stays as declared;
      // binary strings: bytes that are not UTF-8 arrive as a Buffer.
      expect(lines("SELECT js_all_options(if(number = 1, NULL, unhex('FF00'))) AS v, toTypeName(v) FROM numbers(2)")
        .map((row) => row.replace(/#\d+/, ''))).toEqual(['"Buffer:ff00","String"', '"null","String"'])
      register({
        name: 'js_bytes_back', parameterTypes: ['String'], returnType: 'String', binaryStrings: true,
        rowFunction: (s: Uint8Array) => s,
      })
      expect(csv("SELECT hex(js_bytes_back(unhex('FF00C3'))), length(js_bytes_back(unhex('FF00C3')))")).toBe('"FF00C3",3')
    })
  })

  describe('errors', () => {
    it('fails the query with what the function threw, and keeps working', async () => {
      register({
        name: 'js_fail', parameterTypes: ['Int64'], returnType: 'Int64',
        rowFunction: (x: bigint) => { if (x === 0n) throw new Error('zero is not allowed'); return x },
      })
      for (const run of [
        () => csv('SELECT js_fail(toInt64(number)) FROM numbers(2)'),
        () => queryAsync('SELECT js_fail(toInt64(number)) FROM numbers(2)'),
      ]) {
        let error: any
        try { await run() } catch (e) { error = e }
        expect(error).toMatchObject({ code: 'CHDB_QUERY', clickhouseCode: 754 })
        expect(error.message).toMatch(/Scalar function 'js_fail' failed on a batch of \d+ rows: zero is not allowed/)
      }
      // Short-circuit evaluation hands the function only the rows its branch takes.
      expect(lines('SELECT if(number > 0, js_fail(toInt64(number)), -1) FROM numbers(2)')).toEqual(['-1', '1'])
      register({ name: 'js_throw_value', parameterTypes: [], returnType: 'Int64', rowFunction: () => { throw 'plain' } })
      expect(thrown(() => csv('SELECT js_throw_value()')).message).toContain('failed on a batch of 1 rows: plain')
      register({ name: 'js_type_error', parameterTypes: [], returnType: 'Int64', rowFunction: () => (null as any).x })
      expect(thrown(() => csv('SELECT js_type_error()')).message).toMatch(/TypeError: Cannot read properties of null/)
      expect(csv('SELECT 1')).toBe('1')
    })

    it('cuts a long message on a character boundary', () => {
      register({ name: 'js_long', parameterTypes: [], returnType: 'Int64', rowFunction: () => { throw new Error('é'.repeat(5000)) } })
      const message: string = thrown(() => csv('SELECT js_long()')).message
      expect(message).toMatch(/failed on a batch of 1 rows: éé/)
      expect(message.length).toBeLessThan(5000)
      expect(message).not.toContain('�')
    })

    it('checks what a batch function returns', () => {
      register({ name: 'js_short', parameterTypes: ['Int64'], returnType: 'Int64', batchFunction: () => [1n, 2n] })
      expect(thrown(() => csv('SELECT js_short(1)')).message).toContain('batchFunction returned 2 values for 1 rows')
      register({ name: 'js_not_array', parameterTypes: ['Int64'], returnType: 'Int64', batchFunction: () => 5 as any })
      expect(thrown(() => csv('SELECT js_not_array(1)')).message).toContain('batchFunction returned 5 (a number), not an array')
    })

    it('refuses to call into chDB from inside a function', () => {
      const attempts: Record<string, () => unknown> = {
        query: () => query('SELECT 1'),
        queryAsync: () => queryAsync('SELECT 1'),
        register: () => registerScalarFunction({ name: 'js_inner', parameterTypes: [], returnType: 'Int64', rowFunction: () => 1n }),
        drop: () => dropScalarFunction('js_reenter'),
      }
      for (const [what, attempt] of Object.entries(attempts)) {
        const name = register({ name: 'js_reenter', parameterTypes: [], returnType: 'Int64', rowFunction: () => { attempt(); return 1n } })
        expect(thrown(() => csv(`SELECT ${name}()`)).message, what)
          .toContain('chDB cannot be called from inside a scalar function')
        dropScalarFunction(name)
      }
    })

    it('refuses every other entry point too, as an error the function can catch', () => {
      const session = new Session()
      try {
        const attempts: Record<string, () => unknown> = {
          'Session.query': () => session.query('SELECT 1'),
          'Session.queryBind': () => session.queryBind('SELECT {x:UInt8}', { x: 1 }),
          queryBind: () => queryBind('SELECT {x:UInt8}', { x: 1 }),
          'Session.queryStream': () => session.queryStream('SELECT 1'),
          'Session.insert': () => session.insert({ table: 'never_written', values: [{ x: 1 }] }),
          'new Session': () => new Session(),
        }
        const caught: Record<string, string> = {}
        register({
          name: 'js_catches', parameterTypes: ['UInt8'], returnType: 'UInt8',
          batchFunction: ([xs]) => {
            for (const [what, attempt] of Object.entries(attempts)) {
              try { attempt(); caught[what] = 'not refused' } catch (e) { caught[what] = (e as Error).message }
            }
            return xs!
          },
        })
        // The function went on after catching, so the query succeeds.
        expect(session.query('SELECT js_catches(toUInt8(7))', 'CSV').trim()).toBe('7')
        expect(Object.keys(caught)).toEqual(Object.keys(attempts))
        for (const [what, message] of Object.entries(caught)) {
          expect(message, what).toContain('chDB cannot be called from inside a scalar function')
        }
        expect(session.query('SELECT 1', 'CSV').trim()).toBe('1')
      } finally { session.close() }
    })
  })

  describe('closing from inside a function', () => {
    const refusal = 'chDB cannot be called from inside a scalar function'

    it('refuses Session.close() catchably and leaves the session open', () => {
      const session = new Session()
      const caught: unknown[] = []
      const closeInside = () => {
        try { session.close() } catch (e) { caught.push(e) }
      }
      register({
        name: 'js_close_row', parameterTypes: ['UInt8'], returnType: 'UInt8',
        rowFunction: (x: number) => { closeInside(); return x },
      })
      register({
        name: 'js_close_batch', parameterTypes: ['UInt8'], returnType: 'UInt8',
        batchFunction: ([xs]) => { closeInside(); return xs! },
      })
      try {
        // The queries complete, on the very session their functions try to close.
        expect(session.query('SELECT sum(js_close_row(toUInt8(number))) FROM numbers(3)', 'CSV').trim()).toBe('3')
        expect(session.query('SELECT js_close_batch(toUInt8(7))', 'CSV').trim()).toBe('7')
        // Three rows, then one block.
        expect(caught).toHaveLength(4)
        for (const error of caught) expect(error).toMatchObject({ code: 'CHDB_QUERY', message: expect.stringContaining(refusal) })
        expect(session.open).toBe(true)
        expect(session.query('SELECT 1', 'CSV').trim()).toBe('1')
      } finally {
        session.close()
      }
      expect(session.open).toBe(false)
      // Its connection really is gone: a session can bind another directory.
      const other = new Session()
      try {
        expect(other.query('SELECT 2', 'CSV').trim()).toBe('2')
      } finally { other.close() }
    })

    it('refuses cancelling a stream catchably and leaves it to read to the end', async () => {
      const session = new Session()
      const arrowSession = new Session(session.path)
      const runner = new Session(session.path)
      try {
        const stream = session.queryStream('SELECT number AS n FROM numbers(3)')
        const reader = arrowSession.queryArrowStream('SELECT toInt32(number) AS n FROM numbers(3)')
        const caught: string[] = []
        register({
          name: 'js_cancels', parameterTypes: [], returnType: 'UInt8',
          rowFunction: () => {
            for (const open of [stream, reader]) {
              try { open.cancel() } catch (e) { caught.push((e as Error).message) }
            }
            return 1
          },
        })
        expect(runner.query('SELECT js_cancels()', 'CSV').trim()).toBe('1')
        expect(caught).toEqual([expect.stringContaining(refusal), expect.stringContaining(refusal)])
        expect([stream.closed, reader.closed]).toEqual([false, false])
        const rows: number[] = []
        for await (const row of stream.rows<{ n: unknown }>()) rows.push(Number(row.n))
        let batchRows = 0
        for await (const batch of reader) batchRows += (batch as { numRows: number }).numRows
        expect([rows, batchRows, stream.closed, reader.closed]).toEqual([[0, 1, 2], 3, true, true])
      } finally { runner.close(); arrowSession.close(); session.close() }
    })

    it('acts on an abort fired inside a function once the function has returned', async () => {
      const session = new Session()
      const runner = new Session(session.path)
      try {
        const controller = new AbortController()
        const reader = session.queryArrowStream('SELECT toInt32(number) AS n FROM numbers(3)', { signal: controller.signal })
        let closedInside: boolean | undefined
        register({
          name: 'js_aborts', parameterTypes: [], returnType: 'UInt8',
          rowFunction: () => { controller.abort(); closedInside = reader.closed; return 1 },
        })
        // A listener that threw here would surface as an uncaught exception.
        expect(runner.query('SELECT js_aborts()', 'CSV').trim()).toBe('1')
        expect(closedInside).toBe(false)
        await expect.poll(() => reader.closed).toBe(true)
      } finally { runner.close(); session.close() }
    })

    it('refuses closing an Arrow source or reader catchably, and both stay registered', async () => {
      const session = new Session()
      const runner = new Session(session.path)
      try {
        const table = new Table({ x: vectorFromArray([1, 2, 3], new Int32()) })
        const source = registerArrowSource(table, { session })
        const reader = await registerArrowReader([table.batches[0]!], { session })
        const caught: string[] = []
        register({
          name: 'js_closes_sources', parameterTypes: [], returnType: 'UInt8',
          rowFunction: () => {
            try { source.close() } catch (e) { caught.push((e as Error).message) }
            // An async close rejects instead.
            reader.close().catch((e: Error) => { caught.push(e.message) })
            return 1
          },
        })
        expect(runner.query('SELECT js_closes_sources()', 'CSV').trim()).toBe('1')
        await expect.poll(() => caught.length).toBe(2)
        for (const message of caught) expect(message).toContain(refusal)
        const sum = (name: string) => session.queryAsync(`SELECT sum(x) FROM arrowstream('${name}')`, { format: 'CSV' })
        expect((await sum(source.name)).text().trim()).toBe('6')
        expect((await sum(reader.name)).text().trim()).toBe('6')
        source.close()
        await reader.close()
        await drainPending()
        await expect(sum(source.name)).rejects.toThrow()
      } finally { runner.close(); session.close() }
    })

    it('refuses closing a @clickhouse/client connection, which stays usable', async () => {
      const session = new Session()
      const connection = createChdbConnection({ path: session.path })
      try {
        let caught: unknown
        register({
          name: 'js_closes_connection', parameterTypes: [], returnType: 'UInt8',
          rowFunction: () => { connection.close().catch((e) => { caught = e }); return 1 },
        })
        expect(session.query('SELECT js_closes_connection()', 'CSV').trim()).toBe('1')
        await expect.poll(() => caught).toMatchObject({ message: expect.stringContaining(refusal) })
        expect(await connection.ping({ select: true })).toEqual({ success: true })
        await connection.close()
        expect((await connection.ping({ select: true })).success).toBe(false)
      } finally { session.close() }
    })
  })

  describe('entry points', () => {
    const triple = { name: 'js_triple', parameterTypes: ['Int64'], returnType: 'Int64', rowFunction: (x: bigint) => x * 3n }

    it('works from every synchronous and asynchronous query call', async () => {
      register(triple)
      expect(csv('SELECT js_triple(2)')).toBe('6')
      expect(queryBind('SELECT js_triple({x:Int64})', { x: 3 }, 'CSV').trim()).toBe('9')
      expect((await queryAsync('SELECT js_triple(8)', { format: 'CSV' })).text().trim()).toBe('24')
      expect((await queryBindAsync('SELECT js_triple({x:Int64})', { x: 9 }, { format: 'CSV' })).text().trim()).toBe('27')
      await drainPending()
      const session = new Session()
      try {
        expect(session.query('SELECT js_triple(4)', 'CSV').trim()).toBe('12')
        expect(session.queryBind('SELECT js_triple({x:Int64})', { x: 5 }, 'CSV').trim()).toBe('15')
        expect((await session.queryAsync('SELECT js_triple(6)', { format: 'CSV' })).text().trim()).toBe('18')
        expect((await session.queryBindAsync('SELECT js_triple({x:Int64})', { x: 7 }, { format: 'CSV' })).text().trim()).toBe('21')
      } finally { session.close() }
    })

    it('runs a multi-threaded query on engine threads', async () => {
      register({ name: 'js_inc', parameterTypes: ['Int64'], returnType: 'Int64', rowFunction: (x: bigint) => x + 1n })
      const sql = 'SELECT sum(js_inc(toInt64(number))) FROM numbers(2000000) SETTINGS max_threads = 8'
      expect(csv(sql)).toBe('2000001000000')
      expect((await queryAsync(sql, { format: 'CSV' })).text().trim()).toBe('2000001000000')
      register({
        name: 'js_inc_batch', parameterTypes: ['Int64'], returnType: 'Int64',
        batchFunction: ([xs]) => xs!.map((x) => (x as bigint) + 1n),
      })
      expect(csv(sql.replace('js_inc', 'js_inc_batch'))).toBe('2000001000000')
    })

    it('runs concurrent queries that use functions', async () => {
      register(triple)
      const first = new Session()
      const sessions = [first, new Session(first.path), new Session(first.path)]
      try {
        const results = await Promise.all(sessions.map((s) => s.queryAsync(
          'SELECT sum(js_triple(toInt64(number))) FROM numbers(300000) SETTINGS max_threads = 4', { format: 'CSV' })))
        for (const result of results) expect(result.text().trim()).toBe('134999550000')
      } finally { for (const s of sessions) s.close() }
    })

    it('lets a synchronous query wait behind an async one that needs this thread', async () => {
      register(triple)
      const session = new Session()
      try {
        // The async query holds the connection; the synchronous one waits for
        // it on this thread, which has to keep running the async one's blocks.
        const pending = session.queryAsync(
          'SELECT sum(js_triple(toInt64(number))) FROM numbers(3000000) SETTINGS max_threads = 4, max_block_size = 8192',
          { format: 'CSV' })
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(session.query('SELECT js_triple(14)', 'CSV').trim()).toBe('42')
        expect((await pending).text().trim()).toBe('13499995500000')
      } finally { session.close() }
    })

    it('streams results, and cancels a stream whose query is running a function', async () => {
      register(triple)
      const session = new Session()
      try {
        const rows: number[] = []
        for await (const row of session.queryStream('SELECT js_triple(toInt64(number)) AS v FROM numbers(3)').rows<{ v: unknown }>()) {
          rows.push(Number(row.v))
        }
        expect(rows).toEqual([0, 3, 6])
        const bound: number[] = []
        for await (const row of session.queryStreamBind('SELECT js_triple({x:Int64}) AS v', { x: 2 }).rows<{ v: unknown }>()) {
          bound.push(Number(row.v))
        }
        expect(bound).toEqual([6])

        const stream = session.queryStream(
          'SELECT js_triple(toInt64(number)) AS v FROM numbers(5000000) SETTINGS max_block_size = 1000')
        let chunks = 0
        for await (const _ of stream) if (++chunks === 3) break
        expect(stream.closed).toBe(true)
        await drainPending()
        expect(session.query('SELECT js_triple(1)', 'CSV').trim()).toBe('3')
      } finally { session.close() }
    })

    it('reads direct Arrow results, whole and in batches', async () => {
      register(triple)
      const session = new Session()
      try {
        const table = await session.queryArrow('SELECT js_triple(toInt64(number)) AS v FROM numbers(3)') as Table
        expect(table.toArray().map((row) => row.v)).toEqual([0n, 3n, 6n])
        const bound = await session.queryArrowBind('SELECT js_triple({x:Int64}) AS v', { x: 5 }) as Table
        expect(bound.toArray()[0]!.v).toBe(15n)
        const reader = session.queryArrowStream(
          'SELECT js_triple(toInt64(number)) AS v FROM numbers(1000000) SETTINGS max_block_size = 1000')
        let batches = 0
        for await (const _ of reader) if (++batches === 2) break
        expect(reader.closed).toBe(true)
        await drainPending()
      } finally { session.close() }
    })

    it('inserts through functions, from every insert path', async () => {
      register(triple)
      const session = new Session()
      try {
        session.query('CREATE TABLE t (x Int64) ENGINE = MergeTree ORDER BY x')
        session.query('INSERT INTO t SELECT js_triple(toInt64(number)) FROM numbers(10)')
        await session.queryAsync('INSERT INTO t SELECT js_triple(toInt64(number)) FROM numbers(100)')
        session.query('CREATE TABLE d (x Int64, y Int64 DEFAULT js_triple(x)) ENGINE = MergeTree ORDER BY x')
        await session.insert({ table: 'd', values: [{ x: 1 }, { x: 2 }], columns: ['x'] })
        await session.insert({ table: 'd', values: '{"x":3}\n', format: 'JSONEachRow' })
        await session.insert({ table: 'd', values: (async function* () { yield '{"x":4}\n' })(), format: 'JSONEachRow' })
        expect(session.query('SELECT sum(x), count() FROM t', 'CSV').trim()).toBe('14985,110')
        expect(session.query('SELECT groupArray(y) FROM (SELECT y FROM d ORDER BY x)', 'CSV').trim()).toBe('"[3,6,9,12]"')
        // PREWHERE resolves the function again by name.
        expect(session.query('SELECT count() FROM t PREWHERE js_triple(x) > 100', 'CSV').trim()).toBe('88')
      } finally { session.close() }
    })
  })

  describe('threads and exit', () => {
    it('runs a function on the thread that registered it, from queries on any thread', () => {
      const child = runScript(`
        const { Worker } = require('node:worker_threads');
        const m = require('./index.js');
        m.registerScalarFunction({ name: 'main_double', parameterTypes: ['Int64'], returnType: 'Int64', rowFunction: (x) => x * 2n });
        const s = new m.Session();
        const w = new Worker(\`
          const { parentPort, workerData } = require('node:worker_threads');
          const m = require('./index.js');
          const s = new m.Session(workerData);
          s.registerScalarFunction({ name: 'worker_triple', parameterTypes: ['Int64'], returnType: 'Int64', rowFunction: (x) => x * 3n });
          parentPort.on('message', (sql) => {
            try { parentPort.postMessage(s.query(sql, 'CSV').trim()) } catch (e) { parentPort.postMessage('error: ' + e.message) }
          });
          parentPort.postMessage('ready');
        \`, { eval: true, workerData: s.path });
        const reply = () => new Promise((resolve) => w.once('message', resolve));
        (async () => {
          try {
            if (await reply() !== 'ready') throw Error('worker did not start');
            const sum = (f, n) => 'SELECT sum(' + f + '(toInt64(number))) FROM numbers(' + n + ') SETTINGS max_threads = 4';
            // Synchronous on the main thread, calling the worker's function.
            console.log('main->worker', s.query(sum('worker_triple', 100000), 'CSV').trim());
            // Synchronous on the worker, calling the main thread's while it is idle.
            w.postMessage(sum('main_double', 100000));
            console.log('worker->main', await reply());
            // Both at once, each calling the other's function.
            const both = reply();
            w.postMessage('SELECT sum(main_double(toInt64(number)) + worker_triple(toInt64(number))) FROM numbers(100000)');
            console.log('both main', s.query('SELECT sum(worker_triple(toInt64(number)) + main_double(toInt64(number))) FROM numbers(300000)', 'CSV').trim());
            console.log('both worker', await both);
            await w.terminate();
            // Its functions go with it.
            try { s.query('SELECT worker_triple(1)'); console.log('still registered') }
            catch (e) { console.log('after exit', /UNKNOWN_FUNCTION/.test(e.message)) }
          } finally { s.close(); await m.drainPending() }
        })().catch((e) => { console.error(e); process.exitCode = 1 });
      `)
      expect(child.stderr).toBe('')
      expect(child.status).toBe(0)
      expect(child.stdout.split('\n')).toEqual([
        'main->worker 14999850000', 'worker->main 9999900000',
        'both main 224999250000', 'both worker 24999750000', 'after exit true', '',
      ])
    })

    it('releases a worker\'s function on the worker when another thread drops it', () => {
      const child = runScript(`
        const { Worker } = require('node:worker_threads');
        const m = require('./index.js');
        const s = new m.Session();
        const w = new Worker(\`
          const { parentPort, workerData } = require('node:worker_threads');
          const m = require('./index.js');
          const native = require('./build/Release/chdb_node.node');
          const s = new m.Session(workerData);
          s.registerScalarFunction({ name: 'worker_owned', parameterTypes: ['Int64'], returnType: 'Int64', rowFunction: (x) => x });
          parentPort.on('message', () => parentPort.postMessage(native.ScalarFunctionStats()));
          parentPort.postMessage('ready');
        \`, { eval: true, workerData: s.path });
        const reply = () => new Promise((resolve) => w.once('message', resolve));
        (async () => {
          try {
            await reply();
            w.postMessage('stats');
            const before = await reply();
            console.log('query', s.query('SELECT worker_owned(5)', 'CSV').trim());
            m.dropScalarFunction('worker_owned');
            // The worker deletes the reference on its own thread, on its next turn.
            let after;
            for (let i = 0; i < 50; i++) {
              w.postMessage('stats');
              after = await reply();
              if (after.released > before.released) break;
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
            console.log('released', after.released - before.released, 'live', after.live - before.live);
            await w.terminate();
          } finally { s.close(); await m.drainPending() }
        })().catch((e) => { console.error(e); process.exitCode = 1 });
      `)
      expect(child.stderr).toBe('')
      expect(child.status).toBe(0)
      expect(child.stdout).toBe('query 5\nreleased 1 live -1\n')
    })

    it('cancels a stream that runs a worker\'s function while the worker keeps querying', () => {
      const child = runScript(`
        const { Worker } = require('node:worker_threads');
        const m = require('./index.js');
        const s = new m.Session();
        const w = new Worker(\`
          const { parentPort, workerData } = require('node:worker_threads');
          const m = require('./index.js');
          const s = new m.Session(workerData);
          s.registerScalarFunction({ name: 'worker_slow', parameterTypes: ['UInt64'], returnType: 'UInt64',
            batchFunction: ([xs]) => { const t = Date.now(); while (Date.now() - t < 2); return xs } });
          let stop = false;
          const spin = () => { if (!stop) s.queryAsync('SELECT 1').then(() => setImmediate(spin), () => setImmediate(spin)) };
          for (let i = 0; i < 4; i++) spin();
          parentPort.on('message', () => { stop = true; parentPort.postMessage('stopped') });
          parentPort.postMessage('ready');
        \`, { eval: true, workerData: s.path });
        const reply = () => new Promise((resolve) => w.once('message', resolve));
        (async () => {
          try {
            await reply();
            for (let round = 0; round < 10; round++) {
              const reader = s.queryArrowStream('SELECT worker_slow(number) AS v FROM numbers(100000000) SETTINGS max_block_size = 1000, max_threads = 4');
              let batches = 0;
              for await (const _ of reader) if (++batches === 2) break;
              await m.drainPending();
            }
            w.postMessage('stop');
            console.log(await reply());
            await w.terminate();
          } finally { s.close(); await m.drainPending() }
        })().catch((e) => { console.error(e); process.exitCode = 1 });
      `)
      expect(child.stderr).toBe('')
      expect(child.status).toBe(0)
      expect(child.stdout).toBe('stopped\n')
    })

    it('fails a query whose function belongs to a terminated worker, and survives it', () => {
      const child = runScript(`
        const { Worker } = require('node:worker_threads');
        const m = require('./index.js');
        const s = new m.Session();
        const w = new Worker(\`
          const { parentPort, workerData } = require('node:worker_threads');
          const m = require('./index.js');
          const s = new m.Session(workerData);
          s.registerScalarFunction({ name: 'worker_busy', parameterTypes: ['Int64'], returnType: 'Int64',
            rowFunction: (x) => { const t = Date.now(); while (Date.now() - t < 2); return x } });
          parentPort.postMessage('ready');
          setInterval(() => {}, 1000);
        \`, { eval: true, workerData: s.path });
        w.once('message', async () => {
          const pending = s.queryAsync('SELECT sum(worker_busy(toInt64(number))) FROM numbers(100000) SETTINGS max_block_size = 100, max_threads = 2');
          setTimeout(() => w.terminate(), 200);
          try { await pending; console.log('completed') }
          catch (e) { console.log('failed', /Scalar function 'worker_busy' failed/.test(e.message)) }
          console.log('main', s.query('SELECT 1', 'CSV').trim());
          s.close();
        });
      `)
      expect(child.stderr).toBe('')
      expect(child.status).toBe(0)
      expect(child.stdout).toBe('failed true\nmain 1\n')
    })

    it('exits while a query is waiting for a function', () => {
      // The 'exit' teardown fails the waiting calls, so nothing joins a query that cannot finish.
      const inFlight = runScript(`
        const m = require('./index.js');
        m.registerScalarFunction({ name: 'js_identity', parameterTypes: ['Int64'], returnType: 'Int64', rowFunction: (x) => x });
        m.queryAsync('SELECT sum(js_identity(toInt64(number))) FROM numbers(50000000) SETTINGS max_block_size = 8192').catch(() => {});
        setTimeout(() => process.exit(0), 200);
      `)
      expect(inFlight.status).toBe(0)
      for (const call of ['query', 'queryAsync']) {
        const fromInside = runScript(`
          const m = require('./index.js');
          m.registerScalarFunction({ name: 'js_exit', parameterTypes: ['Int64'], returnType: 'Int64',
            rowFunction: (x) => { if (x === 5000n) process.exit(3); return x } });
          m.${call}('SELECT sum(js_exit(toInt64(number))) FROM numbers(1000000) SETTINGS max_threads = 4');
        `)
        expect(fromInside.status, call).toBe(3)
      }
      // A registered function keeps nothing alive.
      const idle = runScript(`
        const m = require('./index.js');
        m.registerScalarFunction({ name: 'js_one', parameterTypes: [], returnType: 'Int64', rowFunction: () => 1n });
        console.log(m.query('SELECT js_one()', 'CSV').trim());
      `)
      expect(idle.status).toBe(0)
      expect(idle.stdout).toBe('1\n')
    })
  })
})
