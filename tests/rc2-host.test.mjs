import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

test('allows the matching rc.2 host while rejecting mixed and unknown releases', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'native-host-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const entry = join(dir, 'host.mjs')
  copyFileSync(new URL('../dist/native/host.js', import.meta.url), entry)
  const { assertNativeHost } = await import(pathToFileURL(entry))
  const install = (name, version) => {
    const pkg = join(dir, 'node_modules', '@deepseek-ai', 'dsh-' + name)
    mkdirSync(pkg, {recursive: true})
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({version}))
  }
  for (const version of ['0.4.0-rc.1', '0.4.0-rc.2']) {
    for (const name of ['subagent', 'tool-subagent', 'tool-subagent-control']) install(name, version)
    assert.doesNotThrow(assertNativeHost)
  }
  install('tool-subagent-control', '0.4.0-rc.1')
  assert.throws(assertNativeHost, /Found tool-subagent-control/)
  install('subagent', '0.4.0-rc.3')
  assert.throws(assertNativeHost, /Unsupported DSH subagent version/)
})
