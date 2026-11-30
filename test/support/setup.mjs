// 测试进程的启动钩子：注册 TS/JSX 转译 loader，并把 jsdom 的全局铺好。
//
// 用法：node --test --import ./test/support/setup.mjs ...
// File / Blob / FormData 故意不换：Node 自带的这几个能被 structuredClone 处理，jsdom 的那几个在
// fake-indexeddb 里会以「could not complete the operation」失败。
// 原来的 vitest.config.ts 用每个文件顶部的 @vitest-environment jsdom 决定环境；这里统一铺好，
// 因为本包的宿主侧代码不读 window，铺上不影响它，省掉按文件分环境的复杂度。
import { register } from 'node:module'
import { JSDOM } from 'jsdom'

register('./loader.mjs', import.meta.url)

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost:3000/',
  pretendToBeVisual: true,
})

const names = [
  'window', 'document', 'navigator', 'location', 'history', 'localStorage', 'sessionStorage',
  'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame',
  'HTMLElement', 'HTMLInputElement', 'HTMLButtonElement', 'HTMLDivElement', 'HTMLSpanElement',
  'Element', 'Node', 'Text', 'Event', 'EventTarget', 'CustomEvent', 'AbortController', 'AbortSignal', 'MouseEvent', 'KeyboardEvent', 'FocusEvent',
  'InputEvent', 'DOMRect', 'Range', 'MutationObserver', 'DocumentFragment', 'NodeList',
  'DOMParser', 'XMLHttpRequest', 'CSSStyleDeclaration',
]

for (const name of names) {
  const value = dom.window[name]
  if (value === undefined) continue
  // navigator 这类全局在 Node 里是只读 getter，直接赋值会抛 TypeError；统一用 defineProperty 覆盖。
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
}

// window 就是 jsdom 的 window；vi.stubGlobal 会同时写 globalThis 与它，否则 `'x' in window` 看不到桩。
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true, writable: true })

// 测试文件顶部的 @test-environment-options {"url": …} 用来换这一份的地址；loader 读到就调这个，
Object.defineProperty(globalThis, '__dshSetTestUrl', {
  value: url => { dom.reconfigure({ url }) },
  configurable: true,
  writable: true,
})