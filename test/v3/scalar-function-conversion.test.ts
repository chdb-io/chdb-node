import { describe, expect, it } from 'vitest'
import { prepareScalarFunction } from '../../src/scalar-function'
import type { NativeColumn, NativeResult, ScalarFunctionDefinition } from '../../src/scalar-function'

// prepareScalarFunction and its dispatcher alone, with no engine: argument
// columns are built here in the shape the addon copies them in.

const identity = (x: unknown) => x
const define = (definition: Partial<ScalarFunctionDefinition>): ScalarFunctionDefinition =>
  ({ name: 'f', parameterTypes: [], returnType: 'Int64', ...definition }) as ScalarFunctionDefinition
const typeError = (definition: unknown): string => {
  try {
    prepareScalarFunction(definition as ScalarFunctionDefinition)
  } catch (e) {
    expect(e).toBeInstanceOf(TypeError)
    return (e as Error).message
  }
  throw new Error('expected a TypeError')
}

// A validity bitmap, least significant bit first, and the null count it holds.
function bitmap(bits: boolean[]): ArrayBuffer {
  const bytes = new Uint8Array(Math.ceil(bits.length / 8))
  bits.forEach((bit, i) => { if (bit) bytes[i >> 3]! |= 1 << (i & 7) })
  return bytes.buffer
}

function column(format: string, values: ArrayBufferView, valid?: boolean[], data?: Uint8Array): NativeColumn {
  const nulls = valid ? valid.filter((v) => !v).length : 0
  const copy = (view: ArrayBufferView) => view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer
  return [format, nulls, valid ? bitmap(valid) : null, copy(values), data ? copy(data) : null]
}

function strings(format: 'u' | 'z', values: Array<string | number[] | null>): NativeColumn {
  const parts = values.map((v) => (v === null ? new Uint8Array(0) : typeof v === 'string' ? Buffer.from(v) : Uint8Array.from(v)))
  const offsets = new Int32Array(values.length + 1)
  parts.forEach((part, i) => { offsets[i + 1] = offsets[i]! + part.length })
  return column(format, offsets, values.map((v) => v !== null), Buffer.concat(parts))
}

// The arguments each row reached the row function with.
function argumentsOf(parameterTypes: string[], columns: NativeColumn[], rows: number, binaryStrings = false): unknown[][] {
  const seen: unknown[][] = []
  const { dispatch } = prepareScalarFunction(define({
    parameterTypes, returnType: 'UInt8', binaryStrings, rowFunction: (...args: unknown[]) => { seen.push(args); return 0 },
  }))
  const out = dispatch(columns, rows)
  if (typeof out === 'string') throw new Error(out)
  return seen
}

// What one batch of results was encoded as.
function encode(returnType: string, results: unknown[]): NativeResult | string {
  return prepareScalarFunction(define({ returnType, batchFunction: () => results })).dispatch([], results.length)
}

function encoded(returnType: string, results: unknown[]): NativeResult {
  const out = encode(returnType, results)
  if (typeof out === 'string') throw new Error(out)
  return out
}

const bits = (bytes: Uint8Array | null, rows: number) =>
  Array.from({ length: rows }, (_, r) => bytes !== null && (bytes[r >> 3]! & (1 << (r & 7))) !== 0)

describe('prepareScalarFunction: definitions', () => {
  it('needs a definition object with a non-empty name without NUL bytes', () => {
    expect(typeError(null)).toBe('registerScalarFunction takes a definition object')
    expect(typeError('f')).toBe('registerScalarFunction takes a definition object')
    for (const name of ['', 5, 'a\0b', undefined]) {
      expect(typeError(define({ name: name as string, rowFunction: identity })))
        .toBe('a scalar function needs a non-empty name without NUL bytes')
    }
  })

  it('takes exactly one of rowFunction and batchFunction, which must be a function', () => {
    expect(typeError(define({}))).toBe("scalar function 'f' needs exactly one of rowFunction and batchFunction")
    expect(typeError(define({ rowFunction: identity, batchFunction: () => [] })))
      .toBe("scalar function 'f' needs exactly one of rowFunction and batchFunction")
    expect(typeError(define({ rowFunction: 5 as never }))).toBe("scalar function 'f': rowFunction must be a function, got 5 (a number)")
    expect(typeError(define({ batchFunction: 'x' as never })))
      .toBe("scalar function 'f': batchFunction must be a function, got 'x' (a string)")
    // An explicit undefined is as good as leaving one out.
    expect(() => prepareScalarFunction(define({ rowFunction: undefined, batchFunction: () => [] }))).not.toThrow()
  })

  it('checks parameterTypes and the boolean options', () => {
    expect(typeError(define({ parameterTypes: 'Int64' as never, rowFunction: identity })))
      .toBe("scalar function 'f': parameterTypes must be an array of ClickHouse type names")
    expect(typeError(define({ volatile: 1 as never, rowFunction: identity })))
      .toBe("scalar function 'f': volatile must be a boolean, got 1 (a number)")
    expect(typeError(define({ specialHandling: null as never, rowFunction: identity })))
      .toBe("scalar function 'f': specialHandling must be a boolean, got null")
    expect(typeError(define({ binaryStrings: 'yes' as never, rowFunction: identity })))
      .toBe("scalar function 'f': binaryStrings must be a boolean, got 'yes' (a string)")
  })

  it('derives each flag as a strict boolean and copies the types', () => {
    const parameterTypes = ['Int64']
    const flags = (options: Partial<ScalarFunctionDefinition>) => {
      const { volatile, specialHandling, binaryStrings } =
        prepareScalarFunction(define({ parameterTypes, rowFunction: identity, ...options }))
      return { volatile, specialHandling, binaryStrings }
    }
    expect(flags({})).toEqual({ volatile: false, specialHandling: false, binaryStrings: false })
    expect(flags({ volatile: true })).toEqual({ volatile: true, specialHandling: false, binaryStrings: false })
    expect(flags({ specialHandling: true, binaryStrings: true, volatile: false }))
      .toEqual({ volatile: false, specialHandling: true, binaryStrings: true })
    const prepared = prepareScalarFunction(define({ parameterTypes, returnType: 'Nullable(String)', rowFunction: identity }))
    parameterTypes.push('String')
    expect(prepared).toMatchObject({ name: 'f', parameterTypes: ['Int64'], returnType: 'Nullable(String)' })
  })
})

describe('prepareScalarFunction: type names', () => {
  it('accepts every supported type, also inside Nullable and LowCardinality', () => {
    for (const type of [
      'Bool', 'Int8', 'Int16', 'Int32', 'Int64', 'UInt8', 'UInt16', 'UInt32', 'UInt64', 'Float32', 'Float64',
      'String', 'FixedString(16)', 'Date', 'Date32', 'DateTime', "DateTime('Asia/Shanghai')", 'DateTime64(3)',
      "DateTime64(9, 'UTC')", "DateTime64(3,'UTC')", 'Nullable(Int64)', 'LowCardinality(String)',
      'LowCardinality(Nullable(String))', ' Nullable( Int64 ) ', 'Nullable(FixedString(3))', "Nullable(DateTime('UTC'))",
    ]) {
      expect(() => prepareScalarFunction(define({ parameterTypes: [type], returnType: type, rowFunction: identity })), type)
        .not.toThrow()
    }
  })

  it('refuses a type without a JS mapping, naming it and what is supported', () => {
    for (const type of [
      'Array(Int64)', 'Decimal(10, 2)', 'UUID', "Enum8('a' = 1)", 'Map(String, Int64)', 'Tuple(Int64)', 'Int128',
      'IPv4', 'BFloat16', 'Nothing', 'Nullable(Array(Int64))', 'LowCardinality(UUID)', 'Variant(Int64, String)',
      // Aliases and spellings ClickHouse would take are refused too: only the canonical names map.
      'BIGINT', 'int64', 'Timestamp',
      // Malformed, or arguments a type does not take.
      'Int64)', 'Nullable(', 'Nullable()', 'Nullable(Int64, String)', 'FixedString', "FixedString('3')", 'DateTime(3)',
      'DateTime64', "DateTime64('UTC')", 'DateTime64(3, 4)', 'Int64(1)',
    ]) {
      const message = typeError(define({ parameterTypes: ['Int64', type], rowFunction: identity }))
      expect(message, type).toBe(`scalar function 'f': parameter 2 type ${JSON.stringify(type)} is not supported by ` +
        'scalar functions; use one of Bool, Int8, Int16, Int32, Int64, UInt8, UInt16, UInt32, UInt64, Float32, ' +
        'Float64, String, FixedString(N), Date, Date32, DateTime, DateTime64, each optionally inside Nullable or ' +
        'LowCardinality')
    }
    expect(typeError(define({ returnType: 'UUID', rowFunction: identity })))
      .toMatch(/^scalar function 'f': return type "UUID" is not supported/)
    for (const [type, shown] of [['', "'' (a string)"], ['  ', "'  ' (a string)"], [undefined, 'undefined'], [5, '5 (a number)']]) {
      expect(typeError(define({ returnType: type as string, rowFunction: identity })))
        .toBe(`scalar function 'f': return type must be a ClickHouse type name such as 'Int64', got ${shown}`)
    }
  })
})

describe('dispatcher: arguments', () => {
  it('reads every integer and float width as its JS type, 64-bit ones as bigint', () => {
    const types = ['Int8', 'UInt8', 'Int16', 'UInt16', 'Int32', 'UInt32', 'Float32', 'Float64', 'Int64', 'UInt64']
    const [low, high] = argumentsOf(types, [
      column('c', new Int8Array([-128, 127])),
      column('C', new Uint8Array([0, 255])),
      column('s', new Int16Array([-32768, 32767])),
      column('S', new Uint16Array([0, 65535])),
      column('i', new Int32Array([-2147483648, 2147483647])),
      column('I', new Uint32Array([0, 4294967295])),
      column('f', new Float32Array([1.5, -0.25])),
      column('g', new Float64Array([0.1, -Infinity])),
      column('l', new BigInt64Array([-(2n ** 63n), 2n ** 63n - 1n])),
      column('L', new BigUint64Array([0n, 2n ** 64n - 1n])),
    ], 2)
    expect(low).toEqual([-128, 0, -32768, 0, -2147483648, 0, 1.5, 0.1, -(2n ** 63n), 0n])
    expect(high).toEqual([127, 255, 32767, 65535, 2147483647, 4294967295, -0.25, -Infinity, 2n ** 63n - 1n, 2n ** 64n - 1n])
  })

  it('reads packed booleans and NULLs across byte boundaries', () => {
    const values = [true, false, true, true, false, false, true, true, true, false, true]
    const valid = values.map((_, r) => ![0, 7, 8, 10].includes(r))
    const rows = argumentsOf(['Nullable(Bool)'], [column('b', new Uint8Array(bitmap(values)), valid)], values.length)
    // A NULL row is null whatever its value bit says.
    expect(rows.map(([v]) => v)).toEqual([null, false, true, true, false, false, true, null, null, false, null])
    // With a null count of 0 the validity bitmap is not read.
    const all = argumentsOf(['Bool'], [['b', 0, bitmap([false, false]), bitmap([true, false]), null]], 2)
    expect(all.map(([v]) => v)).toEqual([true, false])
  })

  it('reads UTF-8 strings, and binary ones as views of the batch', () => {
    const text = argumentsOf(['Nullable(String)'], [strings('u', ['', 'héllo', null, '🙂', 'a'])], 5)
    expect(text.map(([v]) => v)).toEqual(['', 'héllo', null, '🙂', 'a'])
    const bytes = argumentsOf(['String'], [strings('z', [[0xff, 0x00], [], [0x61]])], 3, true)
    expect(bytes.map(([v]) => v instanceof Uint8Array)).toEqual([true, true, true])
    expect(bytes.map(([v]) => [...(v as Uint8Array)])).toEqual([[0xff, 0x00], [], [0x61]])
  })

  it('keeps the NUL padding of a FixedString and refuses one that is not UTF-8', () => {
    const fixed = (bytes: number[]) => column('w:4', Uint8Array.from(bytes))
    const padded = argumentsOf(['FixedString(4)'], [fixed([0x61, 0x62, 0, 0, 0x61, 0x62, 0x63, 0x64, 0xc3, 0xa9, 0, 0])], 3)
    expect(padded.map(([v]) => v)).toEqual(['ab\0\0', 'abcd', 'é\0\0'])
    const invalid = [0xff, 0x61, 0x62, 0x63]
    expect(() => argumentsOf(['Int64', 'FixedString(4)'], [column('l', new BigInt64Array([1n])), fixed(invalid)], 1))
      .toThrow('argument 2 holds a FixedString that is not valid UTF-8; register the function with binaryStrings to ' +
               'receive it as a Uint8Array')
    const [[raw]] = argumentsOf(['FixedString(4)'], [fixed(invalid)], 1, true) as [[Uint8Array]]
    expect([...raw]).toEqual(invalid)
  })

  it('reads dates and timestamps as Dates, rounding sub-millisecond digits down', () => {
    const [[date, seconds, millis, micros, nanos], [date2, seconds2, millis2, micros2, nanos2]] = argumentsOf(
      ['Date32', "DateTime('Asia/Shanghai')", "DateTime64(3, 'UTC')", "DateTime64(6, 'UTC')", "DateTime64(9, 'UTC')"], [
        column('tdD', new Int32Array([-25567, 19782])),
        column('tss:Asia/Shanghai', new BigInt64Array([-1n, 1704164645n])),
        column('tsm:UTC', new BigInt64Array([-1n, 1704164645678n])),
        column('tsu:UTC', new BigInt64Array([-1001n, 1n])),
        column('tsn:UTC', new BigInt64Array([-1n, 1_999_999n])),
      ], 2) as [Date[], Date[]]
    expect([date, date2].map((d) => d!.toISOString())).toEqual(['1900-01-01T00:00:00.000Z', '2024-02-29T00:00:00.000Z'])
    // A timestamp is a moment: the time zone in the format does not move it.
    expect([seconds, seconds2].map((d) => d!.getTime())).toEqual([-1000, 1704164645000])
    expect([millis, millis2].map((d) => d!.getTime())).toEqual([-1, 1704164645678])
    expect([micros, micros2].map((d) => d!.getTime())).toEqual([-2, 0])
    expect([nanos, nanos2].map((d) => d!.getTime())).toEqual([-1, 1])
  })

  it('calls a function without parameters once per row, and names a format it cannot read', () => {
    let calls = 0
    const row = prepareScalarFunction(define({ rowFunction: (...args: unknown[]) => { calls++; return BigInt(args.length) } }))
    expect(typeof row.dispatch([], 3)).not.toBe('string')
    expect(calls).toBe(3)
    let seen: unknown[] = []
    const batch = prepareScalarFunction(define({ batchFunction: (columns, rows) => { seen = [columns, rows]; return [1n, 2n] } }))
    expect(typeof batch.dispatch([], 2)).not.toBe('string')
    expect(seen).toEqual([[], 2])
    expect(prepareScalarFunction(define({ parameterTypes: ['Float32'], rowFunction: identity }))
      .dispatch([['e', 0, null, new ArrayBuffer(2), null]], 1)).toBe("argument 1 arrived as unexpected Arrow format 'e'")
  })
})

describe('dispatcher: results', () => {
  it('packs booleans into bits, and NULLs into a validity bitmap', () => {
    const results = [true, null, false, true, true, false, true, true, null, true]
    const [format, nulls, validity, values] = encoded('Nullable(Bool)', results)
    expect([format, nulls]).toEqual(['b', 2])
    expect(bits(validity, results.length)).toEqual(results.map((v) => v !== null))
    expect(bits(values as Uint8Array, results.length)).toEqual(results.map((v) => v === true))
  })

  it('hands 8- to 32-bit integers and floats back as Float64 for chDB to narrow', () => {
    // A fraction or an out-of-range value goes through unchanged: chDB's
    // accurate cast refuses it, where an Int32Array here would wrap it.
    for (const type of ['Int8', 'UInt16', 'Int32', 'UInt32', 'Float32', 'Float64']) {
      const [format, nulls, validity, values] = encoded(type, [2147483647, -2147483648, 2.5, -0, 4294967296])
      expect([format, nulls, validity], type).toEqual(['g', 0, null])
      expect([...(values as Float64Array)], type).toEqual([2147483647, -2147483648, 2.5, -0, 4294967296])
    }
    expect(encode('Int32', [1n])).toBe('TypeError: batchFunction returned 1n (a bigint), but Int32 takes a number')
    expect(encode('Float64', ['1'])).toBe("TypeError: batchFunction returned '1' (a string), but Float64 takes a number")
  })

  it('takes a bigint or an integer number for Int64, inside its range', () => {
    const accepted = [-(2n ** 63n), 2n ** 63n - 1n, -(2 ** 63), 2 ** 53 + 2, Number.MAX_SAFE_INTEGER, -0, 7n]
    const [format, , , values] = encoded('Int64', accepted)
    expect(format).toBe('l')
    expect([...(values as BigInt64Array)])
      .toEqual([-(2n ** 63n), 2n ** 63n - 1n, -(2n ** 63n), 2n ** 53n + 2n, 9007199254740991n, 0n, 7n])
    const expected = 'but Int64 takes a bigint or an integer number between -2^63 and 2^63-1'
    for (const [value, shown] of [
      [2n ** 63n, '9223372036854775808n (a bigint)'], [2 ** 63, '9223372036854776000 (a number)'],
      [1.5, '1.5 (a number)'], [NaN, 'NaN (a number)'], [Infinity, 'Infinity (a number)'],
      ['1', "'1' (a string)"], [true, 'true (a boolean)'], [{}, 'an object (Object)'], [[], 'an array'],
    ] as const) {
      expect(encode('Int64', [value]), shown).toBe(`TypeError: batchFunction returned ${shown}, ${expected}`)
    }
  })

  it('takes a bigint or an integer number for UInt64, without negatives', () => {
    const [format, , , values] = encoded('UInt64', [0n, 2n ** 64n - 1n, 2 ** 64 - 2048, -0])
    expect(format).toBe('L')
    expect([...(values as BigUint64Array)]).toEqual([0n, 2n ** 64n - 1n, 18446744073709549568n, 0n])
    for (const [value, shown] of [[-1n, '-1n (a bigint)'], [-1, '-1 (a number)'], [2 ** 64, '18446744073709552000 (a number)'],
                                  [2n ** 64n, '18446744073709551616n (a bigint)']] as const) {
      expect(encode('UInt64', [value]), shown).toBe(`TypeError: batchFunction returned ${shown}, ` +
        'but UInt64 takes a non-negative bigint or integer number below 2^64')
    }
  })

  it('writes strings and byte arrays into one binary array', () => {
    const [format, nulls, validity, offsets, data] =
      encoded('Nullable(String)', ['', 'héllo', null, Buffer.from([0xff]), new Uint8Array([1, 2]), '🙂'])
    expect([format, nulls]).toEqual(['z', 1])
    expect(bits(validity, 6)).toEqual([true, true, false, true, true, true])
    expect([...(offsets as Int32Array)]).toEqual([0, 0, 6, 6, 7, 9, 13])
    expect(Buffer.from(data!).toString('hex')).toBe(Buffer.concat([
      Buffer.from('héllo'), Buffer.from([0xff, 1, 2]), Buffer.from('🙂')]).toString('hex'))
    for (const [value, shown] of [[new ArrayBuffer(1), 'an object (ArrayBuffer)'],
                                  [new Uint16Array(1), 'an object (Uint16Array)'], [5, '5 (a number)']] as const) {
      expect(encode('String', [value]), shown)
        .toBe(`TypeError: batchFunction returned ${shown}, but String takes a string or a Uint8Array`)
    }
  })

  it('writes Dates as days or milliseconds, a time before 1970 rounding down to its day', () => {
    const [format, , , days] = encoded('Date', [new Date('1969-12-31T12:00:00Z'), new Date(0), new Date('2024-02-29T23:59:59.999Z')])
    expect(format).toBe('tdD')
    expect([...(days as Int32Array)]).toEqual([-1, 0, 19782])
    const [timestampFormat, , , millis] = encoded("Nullable(DateTime64(6, 'UTC'))", [new Date(-1), null, new Date(1704164645678)])
    expect(timestampFormat).toBe('tsm:UTC')
    expect([...(millis as BigInt64Array)]).toEqual([-1n, 0n, 1704164645678n])
    expect(encode('DateTime', [new Date(NaN)])).toBe('TypeError: batchFunction returned an object (Date), but DateTime takes a valid Date')
    expect(encode('Date', [1700000000000])).toBe('TypeError: batchFunction returned 1700000000000 (a number), but Date takes a valid Date')
  })

  it('allows null only for a Nullable return type', () => {
    expect(encode('String', ['a', null])).toBe('TypeError: batchFunction returned null, but the return type String is not Nullable')
    const row = prepareScalarFunction(define({ returnType: 'Int64', rowFunction: () => null }))
    expect(row.dispatch([], 1)).toBe('TypeError: rowFunction returned null, but the return type Int64 is not Nullable')
    for (const type of ['Nullable(Int64)', 'LowCardinality(Nullable(String))']) {
      const [, nulls, validity] = encoded(type, [null, null, null])
      expect([nulls, bits(validity, 3)], type).toEqual([3, [false, false, false]])
    }
  })

  it('returns what the function threw, or a thenable, as the message', () => {
    class QuotaError extends Error { override name = 'QuotaError' }
    const message = (rowFunction: () => unknown) => prepareScalarFunction(define({ rowFunction })).dispatch([], 1)
    expect(message(() => { throw new QuotaError('over quota') })).toBe('QuotaError: over quota')
    expect(message(() => { throw new Error('plain error') })).toBe('plain error')
    expect(message(() => { throw null })).toBe('null')
    expect(message(() => ({ then() {} })))
      .toBe('TypeError: rowFunction returned a Promise, but a scalar function has to return its value synchronously')
  })

  it('checks that a batch function returns an array of one value per row', () => {
    const batch = (result: unknown) => prepareScalarFunction(define({ batchFunction: () => result as unknown[] })).dispatch([], 2)
    expect(batch(new BigInt64Array(2))).toBe('batchFunction returned an object (BigInt64Array), not an array of 2 values')
    expect(batch(undefined)).toBe('batchFunction returned undefined, not an array of 2 values')
    expect(batch([1n, 2n, 3n])).toBe('batchFunction returned 3 values for 2 rows')
    expect(batch(Promise.resolve([1n, 2n])))
      .toBe('batchFunction returned a Promise, but a scalar function has to return its values synchronously')
  })
})
