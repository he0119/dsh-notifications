/** The published pair must load as-is, without a source transform. */
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it } from './support/harness.mjs'

/** Modules the Host artifact may require at run time: the install environment resolves all of them. */
const HOST_EXTERNALS = [
  '@deepseek-ai/cordis',
  '@deepseek-ai/schemastery',
  '@deepseek-ai/dsh-agent',
  '@deepseek-ai/dsh-api-remote-access',
  '@deepseek-ai/dsh-host-webserver',
  '@deepseek-ai/dsh-session',
  '@deepseek-ai/dsh-typert-protocol',
  '@deepseek-ai/dsh-typert-protocol/remote-info',
  '@deepseek-ai/dsh-typert-registry',
  'open',
  'zod',
]

/** Modules the browser module table provides; everything else must be inlined. */
const CLIENT_EXTERNALS = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots/client',
  '@deepseek-ai/dsh-client-ui-primitives/client',
  '@deepseek-ai/dsh-client-ui-dockkit/client',
]

it('loads the built Host entry with its declared exports', async () => {
  // 宿主导出的 `name` 是插件行 id，不是包名：patch 里的 `id` 决定设置命名空间，`name` 才是模块名。
  const patch = await readFile(resolve('cordis.patch.yml'), 'utf8')
  const rowId = /-\s*id:\s*(\S+)/.exec(patch)?.[1]
  const entry = await import(pathToFileURL(resolve('lib/index.js')).href) as Record<string, unknown>
  expect(rowId).toBeDefined()
  expect(entry.name).toBe(rowId)
  expect(typeof entry.apply).toBe('function')
  expect(typeof entry.Config).toBe('function')
  expect(entry.inject).toEqual(['sessions', 'agents', 'typert', 'typertGateway', 'remoteAccess'])
})

it('imports only install-environment modules from the Host artifact', async () => {
  const source = await readFile(resolve('lib/index.js'), 'utf8')
  const specifiers = [...source.matchAll(/from\s+"([^"]+)"/g)].map(match => match[1]!)
  for (const specifier of specifiers) {
    if (specifier.startsWith('node:')) continue
    expect(HOST_EXTERNALS, `unexpected Host import ${specifier}`).toContain(specifier)
  }
  // The generated codecs belong to this package, so they must be inlined rather than imported.
  expect(specifiers).not.toContain('./typert.host.js')
})

it('emits the browser artifact as one module-table script', async () => {
  const pkg = JSON.parse(await readFile(resolve('package.json'), 'utf8')) as { name: string }
  const source = await readFile(resolve('lib/client.js'), 'utf8')
  expect(source.startsWith('window.__ModuleLoader__.load({')).toBe(true)
  expect(source).toContain(`id: ${JSON.stringify(pkg.name)}`)
  expect(/return module\.exports;\s*\}\s*\}\);\s*(\/\/# sourceMappingURL=[^\n]*)?\s*$/.test(source)).toBe(true)
  const requires = [...source.matchAll(/require\("([^"]+)"\)/g)].map(match => match[1]!)
  for (const specifier of requires) expect(CLIENT_EXTERNALS, `non-baseline Client require ${specifier}`).toContain(specifier)
  expect(requires).toContain('@deepseek-ai/dsh-client-ui-primitives/client')
  expect(source).toContain('dshNotifications')
  expect(source).not.toContain('cyanessNotifications')
})

it('names associated services with a colon in the browser artifact', async () => {
  // DSH 0.4 的 Cordis 暂时把旧的点号键名静默换成冒号，行为测试因此分不出两种写法，只能看产物里的键名。
  const source = await readFile(resolve('lib/client.js'), 'utf8')
  const keys = [...source.matchAll(/["'`]((?:remote|connection|uiSession)[.:][A-Za-z]+)["'`]/g)].map(match => match[1]!)
  expect([...new Set(keys)]).toEqual(['remote:dshNotifications'])
})
