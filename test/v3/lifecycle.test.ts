import { describe, it, expect } from 'vitest'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Session, drainPending } from '../../index.js'
import { ChdbConnection } from '../../src/connection'

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const indexPath = join(repoRoot, 'index.js')

describe('temp dir + close()/open/cleanup (D4, §10)', () => {
  it('uses the chdb-node- temp prefix (D4) and removes it on close', () => {
    const s = new Session()
    const p = s.path
    try {
      expect(basename(p).startsWith('chdb-node-')).toBe(true)
      expect(existsSync(p)).toBe(true)
      expect(s.open).toBe(true)
    } finally {
      s.close() // release the connection even if an assertion above throws
    }
    expect(s.open).toBe(false)
    expect(existsSync(p)).toBe(false)
  })

  it('close() is idempotent and never throws; cleanup() is an alias', () => {
    const s = new Session()
    s.close()
    expect(() => s.close()).not.toThrow()
    expect(() => s.cleanup()).not.toThrow()
    expect(s.open).toBe(false)
  })

  it('supports [Symbol.dispose] (using)', () => {
    const s = new Session()
    const p = s.path
    s[Symbol.dispose]()
    expect(existsSync(p)).toBe(false)
  })

  // The aborted query still runs when close() returns, so the connection goes
  // later, and Windows can delete the directory only after that.
  it('removes the :memory: directory after a close that had to wait for a query', async () => {
    const conn = new ChdbConnection({ path: ':memory:' })
    const dir = conn.chdb.session.path
    const ac = new AbortController()
    const p = conn.query({ query: 'SELECT sleep(0.5) FORMAT CSV', abort_signal: ac.signal })
    ac.abort()
    await expect(p).rejects.toThrow()
    expect(existsSync(dir)).toBe(true)
    await conn.close()
    await drainPending()
    expect(existsSync(dir)).toBe(false)
  })

  it('leaves no temp dir behind when another session at its path closes last', () => {
    const owner = new Session()
    const other = new Session(owner.path)
    try {
      owner.query('CREATE TABLE t (x Int64) ENGINE = MergeTree ORDER BY x')
      owner.query('INSERT INTO t VALUES (7)')
      owner.close()
      // Elsewhere the directory goes with the session that made it.
      if (process.platform === 'win32') {
        expect(other.query('SELECT x FROM t', 'CSV').trim()).toBe('7')
      }
    } finally {
      owner.close()
      other.close()
    }
    expect(existsSync(owner.path)).toBe(false)
  })
})

describe('cleanup safety gates (#30)', () => {
  it('NEVER deletes a user-provided (non-temp) directory', () => {
    const userDir = mkdtempSync(join(tmpdir(), 'user-data-'))
    writeFileSync(join(userDir, 'keep.txt'), 'precious')
    try {
      const s = new Session(userDir)
      expect(s.isTemp).toBe(false)
      s.cleanup()
      // gate 1: the user's directory and its contents survive.
      expect(existsSync(userDir)).toBe(true)
      expect(existsSync(join(userDir, 'keep.txt'))).toBe(true)
    } finally {
      rmSync(userDir, { recursive: true, force: true })
    }
  })

  it('refuses to delete a temp-flagged path that is not a chdb-node temp dir', () => {
    const s = new Session() // real temp session
    const orig = s.path
    const foreign = mkdtempSync(join(tmpdir(), 'foreign-'))
    try {
      // Tamper the path to something not matching the chdb-node- prefix.
      ;(s as any).path = foreign
      s.close()
      // gate 2: refused -> the foreign dir is untouched.
      expect(existsSync(foreign)).toBe(true)
    } finally {
      rmSync(foreign, { recursive: true, force: true })
      rmSync(orig, { recursive: true, force: true }) // orphaned original
    }
  })
})

describe('signal handlers (D3: default OFF, opt-in only)', () => {
  function listenerSnapshot() {
    return {
      SIGINT: process.listeners('SIGINT').slice(),
      SIGTERM: process.listeners('SIGTERM').slice(),
    }
  }
  function restore(snap: ReturnType<typeof listenerSnapshot>) {
    for (const sig of ['SIGINT', 'SIGTERM'] as const) {
      for (const l of process.listeners(sig)) {
        if (!snap[sig].includes(l)) process.removeListener(sig, l as never)
      }
    }
  }

  it('does NOT install signal handlers by default', () => {
    const snap = listenerSnapshot()
    const s = new Session()
    try {
      expect(process.listeners('SIGINT').length).toBe(snap.SIGINT.length)
      expect(process.listeners('SIGTERM').length).toBe(snap.SIGTERM.length)
    } finally {
      s.close()
    }
  })

  it('installs handlers only when opted in', () => {
    const snap = listenerSnapshot()
    const s = new Session('', { installSignalHandlers: true })
    try {
      expect(process.listeners('SIGINT').length).toBe(snap.SIGINT.length + 1)
      expect(process.listeners('SIGTERM').length).toBe(snap.SIGTERM.length + 1)
    } finally {
      s.close()
      restore(snap)
    }
  })

  it('deregisters its opt-in handler on close (no accumulation)', () => {
    const snap = listenerSnapshot()
    const s = new Session('', { installSignalHandlers: true })
    expect(process.listeners('SIGINT').length).toBe(snap.SIGINT.length + 1)
    s.close()
    // close() must remove the handler it registered, restoring the baseline
    expect(process.listeners('SIGINT').length).toBe(snap.SIGINT.length)
    expect(process.listeners('SIGTERM').length).toBe(snap.SIGTERM.length)
  })

  it('does not accumulate listeners across many opt-in sessions', () => {
    const snap = listenerSnapshot()
    for (let i = 0; i < 50; i++) {
      const s = new Session('', { installSignalHandlers: true })
      s.close()
    }
    // every session deregistered on close — back to baseline, no leak/warning
    expect(process.listeners('SIGINT').length).toBe(snap.SIGINT.length)
    expect(process.listeners('SIGTERM').length).toBe(snap.SIGTERM.length)
  })
})

describe('repeated start/stop stability (#17)', () => {
  // The loop blocks this thread, and vitest gives up on a worker it has not
  // heard from for a minute. A cycle takes longer on Windows, so do fewer.
  const cycles = process.platform === 'win32' ? 100 : 1000
  it(`survives ${cycles} create/query/close cycles without crashing`, () => {
    for (let i = 0; i < cycles; i++) {
      const s = new Session()
      try {
        expect(s.query('SELECT 1', 'CSV').trim()).toBe('1')
      } finally {
        s.close() // a single un-closed session here would block all later opens
      }
    }
    // standalone query still works afterwards
    const { query } = require('../../index.js')
    expect(query('SELECT 42', 'CSV').trim()).toBe('42')
  })
})

describe('process-exit cleanup sweep (§10)', () => {
  it('removes a temp dir even if the user never closed the session', () => {
    // Child creates a temp session and exits WITHOUT close(); the exit sweep
    // must release the connection and remove the temp dir.
    const code = `const { Session } = require(${JSON.stringify(indexPath)});
const s = new Session();
process.stdout.write(s.path);`
    const childPath = execFileSync(process.execPath, ['-e', code], { encoding: 'utf8' }).trim()
    expect(basename(childPath).startsWith('chdb-node-')).toBe(true)
    expect(existsSync(childPath)).toBe(false)
  })
})
