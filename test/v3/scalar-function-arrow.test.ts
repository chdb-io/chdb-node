import { describe, expect, it } from 'vitest'
import { query } from '../../index.js'
import { prepareScalarFunction } from '../../src/scalar-function'
import type { ScalarFunctionDefinition } from '../../src/scalar-function'

// The addon's Arrow reader and writer for scalar functions, on argument arrays
// built here, through the RunScalarDispatchForTest hook. chDB never sends most
// of these layouts (slices, absent buffers, dictionaries), and the hook calls
// nothing in chDB.

interface Column {
  name: string
  format: string
  length: number
  nullCount?: number
  buffers: Array<Buffer | null>
  dictionary?: { format: string; length: number; nullCount: number; buffers: Array<Buffer | null> }
}
interface Slice { offset?: number; length?: number; childOffsets?: number[] }
type Outcome =
  | { error: string }
  | { format: string; length: number; nullCount: number; buffers: Array<Buffer | null>; released: boolean }

const native = require('../../build/Release/chdb_node.node') as {
  RunScalarDispatchForTest(dispatch: (...args: any[]) => unknown, columns: Column[], slice?: Slice): Outcome
}

const run = (dispatch: (...args: any[]) => unknown, columns: Column[], slice?: Slice) =>
  native.RunScalarDispatchForTest(dispatch, columns, slice)

// What the row function saw, row by row, and what came back.
function through(definition: Partial<ScalarFunctionDefinition>, columns: Column[], slice?: Slice) {
  const seen: unknown[][] = []
  const rowFunction = definition.rowFunction ?? ((...args: unknown[]) => args[0])
  const { dispatch } = prepareScalarFunction({
    name: 'f', parameterTypes: columns.map(() => 'Nullable(Int32)'), returnType: 'Nullable(Int32)',
    ...definition, rowFunction: (...args: unknown[]) => { seen.push(args); return rowFunction(...args) },
  } as ScalarFunctionDefinition)
  return { seen, outcome: run(dispatch, columns, slice) }
}

const bitmap = (bits: boolean[]) => {
  const bytes = Buffer.alloc(Math.ceil(bits.length / 8))
  bits.forEach((bit, i) => { if (bit) bytes[i >> 3]! |= 1 << (i & 7) })
  return bytes
}
const buffer = (view: ArrayBufferView) => Buffer.from(view.buffer, view.byteOffset, view.byteLength)
function utf8(name: string, values: string[]): Column {
  const offsets = new Int32Array(values.length + 1)
  values.forEach((v, i) => { offsets[i + 1] = offsets[i]! + Buffer.byteLength(v) })
  return { name, format: 'u', length: values.length, buffers: [null, buffer(offsets), Buffer.from(values.join(''))] }
}
const result = (outcome: Outcome) => {
  if ('error' in outcome) throw new Error(outcome.error)
  return outcome
}
const errorOf = (outcome: Outcome) => ('error' in outcome ? outcome.error : 'no error')
const float64 = (b: Buffer | null) => [...new Float64Array(Uint8Array.from(b!).buffer)]
const bits = (b: Buffer | null, rows: number) => Array.from({ length: rows }, (_, r) => b !== null && (b[r >> 3]! & (1 << (r & 7))) !== 0)

describe('scalar function Arrow reader', () => {
  it('reads a sliced struct array of sliced children, with their validity', () => {
    const values = new Int32Array([10, 11, 12, 13, 14, 15, 16, 17])
    const valid = [true, true, true, true, true, false, true, true]
    const column = { name: 'a', format: 'i', length: 8, nullCount: 1, buffers: [bitmap(valid), buffer(values)] }
    // The struct's offset applies to its children on top of their own.
    const { seen, outcome } = through({}, [column], { offset: 2, length: 4, childOffsets: [1] })
    expect(seen.map(([v]) => v)).toEqual([13, 14, null, 16])
    const { length, nullCount, buffers } = result(outcome)
    expect([length, nullCount]).toEqual([4, 1])
    expect(bits(buffers[0]!, 4)).toEqual([true, true, false, true])
  })

  it('reads packed booleans at any bit offset', () => {
    const pattern = Array.from({ length: 20 }, (_, i) => i % 3 === 0)
    const column = { name: 'b', format: 'b', length: 20, buffers: [null, bitmap(pattern)] }
    for (const offset of [0, 5, 8, 13]) {
      const { seen } = through({ parameterTypes: ['Bool'], returnType: 'Bool' }, [column], { offset, length: 7 })
      expect(seen.map(([v]) => v), `offset ${offset}`).toEqual(pattern.slice(offset, offset + 7))
    }
  })

  it('rebases the offsets of a sliced string array', () => {
    const column = utf8('s', ['a', 'bb', 'héé', 'dddd', 'eeeee'])
    const { seen, outcome } = through({ parameterTypes: ['String'], returnType: 'String' }, [column], { offset: 1, childOffsets: [1], length: 2 })
    expect(seen.map(([v]) => v)).toEqual(['héé', 'dddd'])
    const { format, buffers } = result(outcome)
    expect(format).toBe('z')
    expect([...new Int32Array(Uint8Array.from(buffers[1]!).buffer)]).toEqual([0, 5, 9])
    expect(buffers[2]!.toString()).toBe('héédddd')
  })

  it('accepts an absent buffer that would hold no bytes', () => {
    // Only empty strings, so no string data at all.
    const empty = { name: 's', format: 'u', length: 3, buffers: [null, buffer(new Int32Array(4)), null] }
    expect(through({ parameterTypes: ['String'], returnType: 'String' }, [empty]).seen.map(([v]) => v)).toEqual(['', '', ''])
    // No rows, so no values.
    const { seen, outcome } = through({}, [{ name: 'a', format: 'i', length: 0, buffers: [null, null] }])
    expect(seen).toEqual([])
    const { length, buffers } = result(outcome)
    expect(length).toBe(0)
    // The result still gives its values buffer an address: only validity may be absent.
    expect(buffers.map((b) => b && b.length)).toEqual([null, 0])
  })

  it('refuses a dictionary-encoded argument instead of reading its indices', () => {
    const dictionary = utf8('', ['x', 'y'])
    const column = {
      name: 'lc', format: 'i', length: 2, buffers: [null, buffer(new Int32Array([1, 0]))],
      dictionary: { format: 'u', length: 2, nullCount: 0, buffers: dictionary.buffers },
    }
    expect(errorOf(through({ parameterTypes: ['String'], returnType: 'String' }, [column]).outcome))
      .toBe('argument 1 arrived dictionary-encoded, which scalar functions cannot read')
  })

  it('refuses a format or a layout it cannot read, naming the argument', () => {
    const ints = { name: 'a', format: 'i', length: 1, buffers: [null, buffer(new Int32Array([1]))] }
    const cases: Array<[Column, string]> = [
      [{ name: 'h', format: 'e', length: 1, buffers: [null, Buffer.alloc(2)] },
       "argument 2 arrived as Arrow format 'e', which scalar functions cannot read"],
      [{ name: 'n', format: 'i', length: 1, buffers: [null, null] },
       'argument 2 has an Arrow layout scalar functions cannot read'],
      // The first and the last offset of the rows read bound what is copied.
      [{ name: 's', format: 'u', length: 1, buffers: [null, buffer(new Int32Array([3, 1])), Buffer.from('abc')] },
       'argument 2 has invalid Arrow offsets'],
      [{ name: 's', format: 'u', length: 1, buffers: [null, buffer(new Int32Array([-1, 2])), Buffer.from('abc')] },
       'argument 2 has invalid Arrow offsets'],
      [{ name: 's', format: 'u', length: 1, buffers: [null, buffer(new Int32Array([0, 3])), null] },
       'argument 2 has invalid Arrow offsets'],
    ]
    for (const [column, message] of cases) {
      expect(errorOf(through({}, [ints, { ...column, length: 1 }]).outcome), column.format).toBe(message)
    }
  })
})

describe('scalar function Arrow writer', () => {
  it('writes a result with its validity, offsets and data, and releases it', () => {
    const { format, length, nullCount, buffers, released } = result(through(
      { parameterTypes: ['Int32'], returnType: 'Nullable(String)', rowFunction: (x: unknown) => (x === 2 ? null : `n${x}`) },
      [{ name: 'a', format: 'i', length: 3, buffers: [null, buffer(new Int32Array([1, 2, 30]))] }]).outcome)
    expect([format, length, nullCount, released]).toEqual(['z', 3, 1, true])
    expect(bits(buffers[0]!, 3)).toEqual([true, false, true])
    expect([...new Int32Array(Uint8Array.from(buffers[1]!).buffer)]).toEqual([0, 2, 2, 5])
    expect(buffers[2]!.toString()).toBe('n1n30')
    // Without NULLs there is no validity bitmap, and a Float64 array has no data buffer.
    const numbers = result(through({ parameterTypes: ['Int32'], returnType: 'Int32' },
      [{ name: 'a', format: 'i', length: 2, buffers: [null, buffer(new Int32Array([4, 5]))] }]).outcome)
    expect([numbers.format, numbers.buffers.length, numbers.buffers[0]]).toEqual(['g', 2, null])
    expect(float64(numbers.buffers[1]!)).toEqual([4, 5])
  })

  it('checks what a dispatcher returns before chDB could read it', () => {
    const ints = [{ name: 'a', format: 'i', length: 3, buffers: [null, buffer(new Int32Array([1, 2, 3]))] }]
    const malformed = "the function's result came back malformed from its dispatcher"
    const offsets = (...values: number[]) => new Int32Array(values)
    for (const [label, answer, message] of [
      ['too few values', ['g', 0, null, new Float64Array(2), null], malformed],
      ['unknown format', ['q', 0, null, new Float64Array(3), null], malformed],
      ['more nulls than rows', ['g', 4, new Uint8Array(1), new Float64Array(3), null], malformed],
      ['nulls without validity', ['g', 1, null, new Float64Array(3), null], malformed],
      ['offsets not from 0', ['z', 0, null, offsets(1, 1, 1, 1), new Uint8Array(1)], malformed],
      ['decreasing offsets', ['z', 0, null, offsets(0, 2, 1, 2), new Uint8Array(2)], malformed],
      ['data short of the offsets', ['z', 0, null, offsets(0, 1, 2, 3), new Uint8Array(2)], malformed],
      ['not an array', { format: 'g' }, malformed],
      ['a message', 'it went wrong', 'it went wrong'],
    ] as const) {
      expect(errorOf(run(() => answer, ints)), label).toBe(message)
    }
    expect(errorOf(run(() => { throw new RangeError('boom') }, ints))).toBe("the function's JavaScript did not complete: boom")
  })
})

describe('scalar function JS on the JS thread', () => {
  it('refuses to reach chDB from inside a function, and allows it again after', () => {
    const ints = [{ name: 'a', format: 'i', length: 1, buffers: [null, buffer(new Int32Array([1]))] }]
    const attempt = () => {
      try { query('SELECT 1') } catch (e) { return (e as Error).message }
      return 'not refused'
    }
    expect(errorOf(run(attempt, ints)))
      .toBe('chDB cannot be called from inside a scalar function: the query that called the function waits for it to return')
    // A function that throws leaves the guard as it found it.
    expect(errorOf(run(() => { throw new Error('thrown') }, ints))).toMatch(/thrown$/)
    expect(query('SELECT 7', 'CSV').trim()).toBe('7')
  })
})
