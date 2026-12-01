/**
 * Scalar user-defined functions: JS functions that SQL calls by name.
 *
 * chDB evaluates a function once per block of rows. The addon copies each
 * block's Arrow argument buffers into JS memory, calls the dispatcher built
 * here once for the whole block, and wraps the buffers it returns as the Arrow
 * result. Values are converted on this side, where a loop over the rows is
 * cheap: the boundary is crossed once per block, never once per row.
 *
 * Only the types below have a JS mapping. Others are refused at registration
 * rather than passed through in a shape nobody documented.
 */

export interface ScalarFunctionDefinition {
  name: string
  parameterTypes: readonly string[]
  returnType: string
  rowFunction?: (...args: any[]) => unknown
  batchFunction?: (columns: unknown[][], rowCount: number) => unknown[]
  volatile?: boolean
  specialHandling?: boolean
  binaryStrings?: boolean
}

/** One argument column as the addon copies it: format, null count, then the Arrow buffers. */
export type NativeColumn = [
  format: string,
  nullCount: number,
  validity: ArrayBuffer | null,
  values: ArrayBuffer,
  data: ArrayBuffer | null,
]

/** A result for the addon to wrap as an Arrow array of this format. */
export type NativeResult = [
  format: string,
  nullCount: number,
  validity: Uint8Array | null,
  values: ArrayBufferView,
  data: Uint8Array | null,
]

/** What the addon registers. dispatch returns a message instead of throwing. */
export interface PreparedScalarFunction {
  name: string
  parameterTypes: string[]
  returnType: string
  volatile: boolean
  specialHandling: boolean
  binaryStrings: boolean
  dispatch: (columns: NativeColumn[], rowCount: number) => NativeResult | string
}

type Mapping = 'boolean' | 'number' | 'bigint' | 'string' | 'date' | 'timestamp'

interface DeclaredType {
  /** The base type inside any wrappers: messages name it, and it tells Int64 from UInt64. */
  name: string
  mapping: Mapping
  nullable: boolean
}

const SUPPORTED =
  'Bool, Int8, Int16, Int32, Int64, UInt8, UInt16, UInt32, UInt64, Float32, Float64, String, ' +
  'FixedString(N), Date, Date32, DateTime, DateTime64, each optionally inside Nullable or LowCardinality'

const MAPPINGS: Readonly<Record<string, Mapping>> = {
  Bool: 'boolean',
  Int8: 'number', Int16: 'number', Int32: 'number',
  UInt8: 'number', UInt16: 'number', UInt32: 'number',
  Float32: 'number', Float64: 'number',
  Int64: 'bigint', UInt64: 'bigint',
  String: 'string', FixedString: 'string',
  Date: 'date', Date32: 'date',
  DateTime: 'timestamp', DateTime64: 'timestamp',
}

interface TypeNode { name: string; args: Array<TypeNode | string> }

// A ClickHouse type name is an identifier with optional parenthesized
// arguments, each a type, a number or a quoted string: enough to see which
// base type the wrappers hold and whether the arguments are plausible. The
// engine parses the original text again and has the last word.
function parseTypeName(text: string): TypeNode | undefined {
  const tokens = text.match(/[A-Za-z_][A-Za-z0-9_]*|-?\d+|'(?:[^'\\]|\\.)*'|[(),]|\S/g) ?? []
  let at = 0
  const node = (): TypeNode | undefined => {
    const name = tokens[at++]
    if (!name || !/^[A-Za-z_]/.test(name)) return undefined
    const args: Array<TypeNode | string> = []
    if (tokens[at] === '(') {
      at++
      while (tokens[at] !== ')') {
        const token = tokens[at]
        if (token === undefined) return undefined
        if (/^[A-Za-z_]/.test(token)) {
          const inner = node()
          if (!inner) return undefined
          args.push(inner)
        } else if (/^(?:-?\d+|'.*')$/.test(token)) {
          args.push(token)
          at++
        } else {
          return undefined
        }
        if (tokens[at] === ',') at++
        else if (tokens[at] !== ')') return undefined
      }
      at++
    }
    return { name, args }
  }
  const root = node()
  return root && at === tokens.length ? root : undefined
}

function declaredType(text: unknown, what: string): DeclaredType {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new TypeError(`${what} must be a ClickHouse type name such as 'Int64', got ${describe(text)}`)
  }
  let node = parseTypeName(text)
  let nullable = false
  while (node && (node.name === 'Nullable' || node.name === 'LowCardinality') && node.args.length === 1) {
    const inner = node.args[0]
    if (typeof inner === 'string') break
    nullable ||= node.name === 'Nullable'
    node = inner
  }
  const mapping = node && MAPPINGS[node.name]
  const args = node ? node.args : []
  const literal = (i: number, pattern: RegExp) => typeof args[i] === 'string' && pattern.test(args[i] as string)
  const shaped = node !== undefined && (
    node.name === 'FixedString' ? args.length === 1 && literal(0, /^\d+$/)
    : node.name === 'DateTime' ? args.length === 0 || (args.length === 1 && literal(0, /^'/))
    : node.name === 'DateTime64' ? (args.length === 1 || args.length === 2) && literal(0, /^\d+$/) &&
                                   (args.length === 1 || literal(1, /^'/))
    : args.length === 0)
  if (!node || !mapping || !shaped) {
    throw new TypeError(`${what} ${JSON.stringify(text)} is not supported by scalar functions; ` +
                        `use one of ${SUPPORTED}`)
  }
  return { name: node.name, mapping, nullable }
}

function describe(value: unknown): string {
  if (value === null) return 'null'
  if (value === undefined) return 'undefined'
  if (typeof value === 'string') return `'${value.length > 40 ? value.slice(0, 40) + '…' : value}' (a string)`
  if (typeof value === 'bigint') return `${value}n (a bigint)`
  if (typeof value === 'number' || typeof value === 'boolean') return `${value} (a ${typeof value})`
  if (typeof value === 'function') return 'a function'
  return Array.isArray(value) ? 'an array' : `an object (${Object.prototype.toString.call(value).slice(8, -1)})`
}

function isThenable(value: unknown): boolean {
  return typeof value === 'object' && value !== null && typeof (value as { then?: unknown }).then === 'function'
}

function messageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.name && error.name !== 'Error' ? `${error.name}: ${error.message}` : error.message
  }
  return String(error)
}

// chDB validates a String argument's UTF-8 itself, but a FixedString arrives
// as raw bytes, so it is checked here instead of being decoded lossily.
const utf8 = new TextDecoder('utf-8', { fatal: true })

const MS_PER_DAY = 86_400_000
const INT64_MIN = -(2n ** 63n)
const INT64_MAX = 2n ** 63n - 1n
const UINT64_MAX = 2n ** 64n - 1n

function floorDiv(value: bigint, divisor: bigint): bigint {
  const quotient = value / divisor
  return value % divisor < 0n ? quotient - 1n : quotient
}

// One argument column as JS values, decided by the Arrow format chDB sent:
// the declared type picked it, and the format alone says how to read it.
function decodeColumn(column: NativeColumn, rows: number, binaryStrings: boolean, index: number): unknown[] {
  const [format, nullCount, validityBuffer, valuesBuffer, dataBuffer] = column
  const out = new Array<unknown>(rows)
  const valid = nullCount !== 0 && validityBuffer ? new Uint8Array(validityBuffer) : null
  const isNull = (r: number) => valid !== null && (valid[r >> 3]! & (1 << (r & 7))) === 0
  const read = (values: ArrayLike<number | bigint>, convert: (v: any) => unknown = (v) => v) => {
    for (let r = 0; r < rows; r++) out[r] = isNull(r) ? null : convert(values[r])
  }
  switch (format) {
    case 'b': {
      const bits = new Uint8Array(valuesBuffer)
      for (let r = 0; r < rows; r++) out[r] = isNull(r) ? null : (bits[r >> 3]! & (1 << (r & 7))) !== 0
      break
    }
    case 'c': read(new Int8Array(valuesBuffer)); break
    case 's': read(new Int16Array(valuesBuffer)); break
    case 'i': read(new Int32Array(valuesBuffer)); break
    case 'C': read(new Uint8Array(valuesBuffer)); break
    case 'S': read(new Uint16Array(valuesBuffer)); break
    case 'I': read(new Uint32Array(valuesBuffer)); break
    case 'f': read(new Float32Array(valuesBuffer)); break
    case 'g': read(new Float64Array(valuesBuffer)); break
    case 'l': read(new BigInt64Array(valuesBuffer)); break
    case 'L': read(new BigUint64Array(valuesBuffer)); break
    case 'tdD': read(new Int32Array(valuesBuffer), (days: number) => new Date(days * MS_PER_DAY)); break
    case 'u':
    case 'z': {
      const offsets = new Int32Array(valuesBuffer)
      const data = Buffer.from(dataBuffer ?? new ArrayBuffer(0))
      for (let r = 0; r < rows; r++) {
        if (isNull(r)) { out[r] = null; continue }
        // Binary values are views into this batch's own copy, which JS owns.
        out[r] = format === 'u' ? data.toString('utf8', offsets[r], offsets[r + 1])
          : data.subarray(offsets[r], offsets[r + 1])
      }
      break
    }
    default: {
      const fixed = /^w:(\d+)$/.exec(format)
      if (fixed) {
        const width = Number(fixed[1])
        const data = Buffer.from(valuesBuffer)
        for (let r = 0; r < rows; r++) {
          if (isNull(r)) { out[r] = null; continue }
          const value = data.subarray(r * width, (r + 1) * width)
          if (binaryStrings) { out[r] = value; continue }
          try {
            out[r] = utf8.decode(value)
          } catch {
            throw new Error(`argument ${index + 1} holds a FixedString that is not valid UTF-8; register the ` +
                            'function with binaryStrings to receive it as a Uint8Array')
          }
        }
        break
      }
      const timestamp = /^ts([smun]):/.exec(format)
      if (!timestamp) throw new Error(`argument ${index + 1} arrived as unexpected Arrow format '${format}'`)
      const unit = timestamp[1]
      read(new BigInt64Array(valuesBuffer), (v: bigint) => new Date(
        unit === 's' ? Number(v) * 1000
          : unit === 'm' ? Number(v)
            : Number(floorDiv(v, unit === 'u' ? 1000n : 1_000_000n))))
    }
  }
  return out
}

type Encoder = (results: ArrayLike<unknown>, rows: number) => NativeResult

// The Arrow array a result is sent back as. chDB converts it to the declared
// type the way CAST does and rejects a value that does not fit, so numbers go
// as Float64 and chDB refuses a fraction or an out-of-range value for an
// integer type instead of wrapping it. 64-bit integers keep their own types,
// which a double could not carry exactly.
function makeEncoder(type: DeclaredType, label: string): Encoder {
  const reject = (value: unknown, expected: string): never => {
    if (isThenable(value)) {
      throw new TypeError(`${label} returned a Promise, but a scalar function has to return its value synchronously`)
    }
    throw new TypeError(`${label} returned ${describe(value)}, but ${type.name} takes ${expected}`)
  }
  const validityFor = (results: ArrayLike<unknown>, rows: number): [Uint8Array | null, number] => {
    let validity: Uint8Array | null = null
    let nulls = 0
    for (let r = 0; r < rows; r++) {
      const value = results[r]
      if (value !== null) continue
      if (!type.nullable) {
        throw new TypeError(`${label} returned null, but the return type ${type.name} is not Nullable`)
      }
      if (!validity) validity = new Uint8Array((rows + 7) >> 3).fill(0xff)
      validity[r >> 3]! &= ~(1 << (r & 7))
      nulls++
    }
    return [validity, nulls]
  }
  const fixedWidth = <T extends ArrayBufferView & { [index: number]: number | bigint }>(
    format: string, make: (rows: number) => T, convert: (value: unknown) => number | bigint): Encoder =>
    (results, rows) => {
      const [validity, nulls] = validityFor(results, rows)
      const values = make(rows)
      for (let r = 0; r < rows; r++) if (results[r] !== null) values[r] = convert(results[r])
      return [format, nulls, validity, values, null]
    }
  const dateOf = (value: unknown): number => {
    if (!(value instanceof Date) || Number.isNaN(value.getTime())) return reject(value, 'a valid Date')
    return value.getTime()
  }

  switch (type.mapping) {
    case 'boolean':
      return (results, rows) => {
        const [validity, nulls] = validityFor(results, rows)
        const bits = new Uint8Array((rows + 7) >> 3)
        for (let r = 0; r < rows; r++) {
          const value = results[r]
          if (value === null) continue
          if (typeof value !== 'boolean') reject(value, 'a boolean')
          if (value) bits[r >> 3]! |= 1 << (r & 7)
        }
        return ['b', nulls, validity, bits, null]
      }
    case 'number':
      return fixedWidth('g', (rows) => new Float64Array(rows), (value) =>
        typeof value === 'number' ? value : reject(value, 'a number'))
    case 'bigint': {
      const unsigned = type.name === 'UInt64'
      const min = unsigned ? 0n : INT64_MIN
      const max = unsigned ? UINT64_MAX : INT64_MAX
      const expected = unsigned ? 'a non-negative bigint or integer number below 2^64'
        : 'a bigint or an integer number between -2^63 and 2^63-1'
      return fixedWidth(unsigned ? 'L' : 'l',
        (rows) => unsigned ? new BigUint64Array(rows) : new BigInt64Array(rows),
        (value) => {
          const big = typeof value === 'bigint' ? value
            : typeof value === 'number' && Number.isInteger(value) ? BigInt(value) : reject(value, expected)
          return big < min || big > max ? reject(value, expected) : big
        })
    }
    case 'date':
      return fixedWidth('tdD', (rows) => new Int32Array(rows), (value) => Math.floor(dateOf(value) / MS_PER_DAY))
    case 'timestamp':
      // Milliseconds are what a Date holds. chDB truncates them for DateTime
      // and for DateTime64 with fewer than three digits of precision.
      return fixedWidth('tsm:UTC', (rows) => new BigInt64Array(rows), (value) => BigInt(dateOf(value)))
    case 'string':
      // Binary rather than UTF-8: a Uint8Array may hold any bytes, and chDB
      // reads either into a String.
      return (results, rows) => {
        const [validity, nulls] = validityFor(results, rows)
        const offsets = new Int32Array(rows + 1)
        let size = 0
        for (let r = 0; r < rows; r++) {
          const value = results[r]
          if (typeof value === 'string') size += Buffer.byteLength(value, 'utf8')
          else if (value instanceof Uint8Array) size += value.byteLength
          else if (value !== null) reject(value, 'a string or a Uint8Array')
          if (size > 0x7fffffff) throw new RangeError(`${label} returned more than 2 GiB of strings for one batch`)
          offsets[r + 1] = size
        }
        const data = Buffer.allocUnsafe(size)
        for (let r = 0; r < rows; r++) {
          const value = results[r]
          if (typeof value === 'string') data.write(value, offsets[r]!, 'utf8')
          else if (value instanceof Uint8Array) data.set(value, offsets[r]!)
        }
        return ['z', nulls, validity, offsets, data]
      }
  }
}

/**
 * Validate a definition and build what the addon registers. Throws a TypeError
 * for a malformed definition or a type without a JS mapping; the engine checks
 * the rest (the name, and the types' own validity) when the addon registers it.
 */
export function prepareScalarFunction(definition: ScalarFunctionDefinition): PreparedScalarFunction {
  if (definition === null || typeof definition !== 'object') {
    throw new TypeError('registerScalarFunction takes a definition object')
  }
  const { name, parameterTypes, returnType, rowFunction, batchFunction } = definition
  if (typeof name !== 'string' || name === '' || name.includes('\0')) {
    throw new TypeError('a scalar function needs a non-empty name without NUL bytes')
  }
  if ((rowFunction === undefined) === (batchFunction === undefined)) {
    throw new TypeError(`scalar function '${name}' needs exactly one of rowFunction and batchFunction`)
  }
  const fn = rowFunction ?? batchFunction
  if (typeof fn !== 'function') {
    throw new TypeError(`scalar function '${name}': ${rowFunction ? 'rowFunction' : 'batchFunction'} ` +
                        `must be a function, got ${describe(fn)}`)
  }
  if (!Array.isArray(parameterTypes)) {
    throw new TypeError(`scalar function '${name}': parameterTypes must be an array of ClickHouse type names`)
  }
  for (const option of ['volatile', 'specialHandling', 'binaryStrings'] as const) {
    const value = definition[option]
    if (value !== undefined && typeof value !== 'boolean') {
      throw new TypeError(`scalar function '${name}': ${option} must be a boolean, got ${describe(value)}`)
    }
  }
  parameterTypes.forEach((type, i) => declaredType(type, `scalar function '${name}': parameter ${i + 1} type`))
  const label = rowFunction ? 'rowFunction' : 'batchFunction'
  const encode = makeEncoder(declaredType(returnType, `scalar function '${name}': return type`), label)
  const binaryStrings = definition.binaryStrings === true

  const dispatch = (columns: NativeColumn[], rows: number): NativeResult | string => {
    try {
      const args = columns.map((column, i) => decodeColumn(column, rows, binaryStrings, i))
      if (batchFunction) {
        const results = batchFunction(args, rows)
        if (isThenable(results)) {
          return 'batchFunction returned a Promise, but a scalar function has to return its values synchronously'
        }
        if (!Array.isArray(results)) return `batchFunction returned ${describe(results)}, not an array of ${rows} values`
        if (results.length !== rows) return `batchFunction returned ${results.length} values for ${rows} rows`
        return encode(results, rows)
      }
      const row = rowFunction!
      const results = new Array<unknown>(rows)
      const [a, b, c] = args
      switch (args.length) {
        case 0: for (let r = 0; r < rows; r++) results[r] = row(); break
        case 1: for (let r = 0; r < rows; r++) results[r] = row(a![r]); break
        case 2: for (let r = 0; r < rows; r++) results[r] = row(a![r], b![r]); break
        case 3: for (let r = 0; r < rows; r++) results[r] = row(a![r], b![r], c![r]); break
        default:
          for (let r = 0; r < rows; r++) results[r] = row(...args.map((column) => column[r]))
      }
      return encode(results, rows)
    } catch (error) {
      return messageOf(error)
    }
  }

  return {
    name,
    parameterTypes: [...parameterTypes],
    returnType,
    volatile: definition.volatile === true,
    specialHandling: definition.specialHandling === true,
    binaryStrings,
    dispatch,
  }
}
