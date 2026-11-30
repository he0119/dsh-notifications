/**
 * 发布内容自检：把 `package.json` 的 `files` 白名单真的过一遍打包器的规则。
 *
 * 用发布那一步同一个打包器（`pnpm pack`）而不是复述 `files` 规则：发布走的是 `pnpm publish`，
 * 两者只差最后那一下 PUT；复述一遍等于又写一份会和打包器漂移的实现。
 *
 * 核对三件只有发布那一刻才会暴露的事：
 * 1. 运行期文件一个都不少（`lib/index.js`、`lib/client.js`、`cordis.patch.yml`、语言文件、图标）；
 * 2. `main` / `exports` / `dsh.bundle.patch` / `icon` 指向的每个路径都在包里；
 * 3. `src/`、`test/`、`node_modules/` 没有被打进包。
 *
 * 外加一条跨文件不变式：`cordis.patch.yml` 里 insert 的 `name` 必须等于本包名。
 *
 * ⚠️ 必须在 `npm run build` 之后跑。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

/**
 * 找到 pnpm，并给出「怎么跑它」。
 *
 * 优先用 `npm_execpath`：`pnpm run` 会把 pnpm 自己的入口放在这个变量里（corepack 是 `.cjs`，独立二进制
 * 是原生可执行文件），两种都能直接跑，版本就是这次跑脚本的版本。没有这个变量（例如直接
 * `node scripts/check-package.mjs`）时退回 PATH 上的 `pnpm`。
 */
function resolvePnpm() {
  const execpath = process.env.npm_execpath
  if (execpath !== undefined && existsSync(execpath) && basename(execpath).includes('pnpm')) {
    return /\.[cm]?js$/.test(execpath)
      ? { command: process.execPath, args: [execpath], shell: false }
      : { command: execpath, args: [], shell: false }
  }
  // Windows 上 `pnpm` 是 `.cmd`，要经过 shell 才起得来；POSIX 不需要。
  return process.platform === 'win32'
    ? { command: 'pnpm.cmd', args: [], shell: true }
    : { command: 'pnpm', args: [], shell: false }
}

// 让 pnpm 把缓存与存储写进一次性临时目录，别碰用户真实的 ~/.cache/pnpm。
// 受限环境（开发就在 DSH 的文件沙箱里）下用户缓存目录可能不可写，那会以「环境不对」的样子失败，
// 断言指不到真正的原因。
const sandbox = mkdtempSync(join(tmpdir(), 'dsh-notifications-check-'))
let packed
const pnpm = resolvePnpm()
try {
  packed = spawnSync(
    pnpm.command,
    // 跳过生命周期脚本：本包没有 prepack/prepare，但万一将来加了，也不该在自检里顺带跑构建。
    // --ignore-scripts：packageManager 钉在 pnpm 12，这个旗标它认；更早的 pnpm 不认。
    [...pnpm.args, 'pack', '--dry-run', '--json', '--ignore-scripts'],
    {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      shell: pnpm.shell,
      env: {
        ...process.env,
        npm_config_cache: sandbox,
        npm_config_store_dir: join(sandbox, 'store'),
        XDG_CACHE_HOME: join(sandbox, 'cache'),
        npm_config_update_notifier: 'false',
      },
    },
  )
} finally {
  rmSync(sandbox, { recursive: true, force: true })
}assert.equal(packed.status, 0, `pnpm pack 失败：\n${packed.stderr || packed.error?.message}`)

// pnpm 的 --json 是一层对象（{ name, version, filename, files }），npm 是只含一个元素的数组。
const manifest = JSON.parse(packed.stdout)
const shipped = new Set(manifest.files.map(file => file.path))

// 1. 运行期文件：装进宿主之后真的会被读到的那些。
const REQUIRED = [
  'lib/index.js',
  'lib/client.js',
  'cordis.patch.yml',
  'package.json',
  'README.md',
  'README.en.md',
  'LICENSE',
  'icon.svg',
  'locale/en.json',
  'locale/zh.json',
  'docs/development.md',
]
for (const path of REQUIRED) assert.ok(shipped.has(path), `包里缺少运行期文件：${path}（跑过 build 了吗？）`)

// 2. 入口自洽：manifest 里指向的每个路径都必须真的在包里。
function collectPaths(value, out = []) {
  if (typeof value === 'string') {
    if (value.startsWith('./')) out.push(value.slice(2))
  } else if (Array.isArray(value)) {
    for (const item of value) collectPaths(item, out)
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collectPaths(item, out)
  }
  return out
}
for (const path of collectPaths({ main: pkg.main, exports: pkg.exports, icon: pkg.icon, dsh: pkg.dsh?.bundle })) {
  if (path.includes('*')) {
    const pattern = new RegExp('^' + path.replaceAll('.', '\\.').replaceAll('*', '[^/]+') + '$')
    assert.ok([...shipped].some(file => pattern.test(file)), `导出通配条目没有匹配到任何文件：${path}`)
    continue
  }
  assert.ok(shipped.has(path), `manifest 指向的文件不在包里：${path}`)
}

// 3. 源码、测试与依赖不进包。
for (const file of shipped) {
  assert.ok(!file.startsWith('src/'), `源码被打进包了：${file}`)
  assert.ok(!file.startsWith('test/'), `测试被打进包了：${file}`)
  assert.ok(!file.startsWith('node_modules/'), `依赖被打进包了：${file}`)
}

// 4. patch 里的 name 必须等于包名，否则装进 profile 会「找不到模块」。
const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
const names = [...patch.matchAll(/^\s*name:\s*(.+)$/gm)].map(match => match[1].trim().replace(/^['"]|['"]$/g, ''))
assert.ok(names.length > 0, 'cordis.patch.yml 里没有 name 行')
for (const name of names) assert.equal(name, pkg.name, `cordis.patch.yml 的 name 与包名不一致：${name}`)

console.log(`check-package: ok（${shipped.size} 个文件）`)
