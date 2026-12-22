import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { loadNative, platformKey } from '../../src/loader'

describe('native loader (Item 1)', () => {
  it('platformKey reflects the current runtime', () => {
    expect(platformKey()).toBe(`${process.platform}-${process.arch}`)
  })

  it('loadNative resolves a working addon (dev fallback to build/Release here)', () => {
    const native: any = loadNative()
    expect(typeof native.Query).toBe('function')
    expect(typeof native.CreateConnection).toBe('function')
    // cached: a second call returns the same object
    expect(loadNative()).toBe(native)
  })

  it('says that Windows is supported on x64 only', () => {
    const script = `
      Object.defineProperty(process, 'platform', { value: 'win32' });
      Object.defineProperty(process, 'arch', { value: 'arm64' });
      process.dlopen = () => { throw new Error('wrong architecture') };
      try { require('./dist/loader.js').loadNative() } catch (e) { process.stdout.write(e.message) }
    `
    const child = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' })
    expect(child.stdout).toMatch(/win32-arm64.*x64 only/)
  })
})
