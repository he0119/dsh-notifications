// 把 .ts / .tsx 用 TypeScript 就地转译，并把两个官方客户端包指到测试替身。
// 
// 为什么需要它：node --test 只会擦除类型，不会处理 JSX 与装饰器（src/runtime/index.ts 用了标准装饰器，
// test/delivery.spec.tsx 是唯一一份 .tsx）。这里用仓库本来就有的 typescript 做一次 transpileModule，
// 语义与 vitest 那份 vitest.config.ts 的 oxc/装饰器插件对齐；转译只在测试进程里发生，不产出文件。
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const STUBS = new Map([
  ['@deepseek-ai/dsh-client-ui-primitives/client', new URL('../stubs/ui-primitives.tsx', import.meta.url).href],
  ['@deepseek-ai/dsh-client-store', new URL('../stubs/client-store.ts', import.meta.url).href],
])

export function resolve(specifier, context, nextResolve) {
  const stub = STUBS.get(specifier)
  if (stub !== undefined) return { url: stub, shortCircuit: true }
  return nextResolve(specifier, context)
}

export async function load(url, context, nextLoad) {
  // CSS 模块在测试里只被 import、不被断言：给一个空对象即可（vitest 默认也是这么处理的）。
  if (url.startsWith('file:') && url.endsWith('.css')) return { format: 'module', source: 'export default {}', shortCircuit: true }
  if (!url.startsWith('file:') || !/\.[cm]?tsx?$/.test(url)) return nextLoad(url, context)
  const path = fileURLToPath(url)
  const source = await readFile(path, 'utf8')
  // 测试文件顶部的 @test-environment-options：只支持 { url }，用来给这一份换 location。
  // 注意：load 钩子跑在 loader 线程里，摸不到主线程的 globalThis，所以不能在这里直接改 jsdom；
  // 改成往模块体最前面插一句调用，让它在主线程求值时执行。
  let prologue = ''
  const options = /@test-environment-options\s+(\{[^\n]*\})/.exec(source)
  if (options !== null) {
    try {
      const parsed = JSON.parse(options[1])
      if (typeof parsed.url === 'string') prologue = 'globalThis.__dshSetTestUrl?.(' + JSON.stringify(parsed.url) + ')\n'
    } catch {}
  }
  const { outputText } = ts.transpileModule(source, {
    fileName: path,
    compilerOptions: {
      target: ts.ScriptTarget.ES2024,
      module: ts.ModuleKind.ESNext,
      jsx: ts.JsxEmit.ReactJSX,
      sourceMap: false,
      esModuleInterop: true,
    },
  })
  return { format: 'module', source: prologue + outputText, shortCircuit: true }
}