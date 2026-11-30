// 测试用的小工具层：把 describe / it / expect / vi 这套写法接到 node:test 与 node:assert 上。
//
// 本仓库的测试从 vitest 迁到 node:test 时保留了原来的断言写法，省得把三千多行用例全部重写；
// 这里只实现真正用到的那部分语义（matcher 清单见 matchers 对象），不是通用实现。要加新写法就在这里补。
import { isDeepStrictEqual } from 'node:util'
import { test as nodeTest } from 'node:test'

function conditional(base) {
  const call = (...args) => {
    const fn = args.pop()
    if (typeof fn !== 'function') return base(...args, fn)
    const wrapped = t => {
      const context = Object.create(t)
      const local = []
      context.onTestFinished = callback => local.push(callback)
      context.onTestFailed = callback => local.push(callback)
      return Promise.resolve()
        .then(() => fn(context))
        .finally(async () => {
          for (const callback of [...local].reverse()) await callback()
          for (const callback of [...finishers].reverse()) await callback()
          local.length = 0
          finishers.length = 0
          // 兜底：一个用例把假定时器或全局桩留在那儿，会毒到同进程里后面的文件（真实表现是挂住）。
          if (fakeTimersActive) { fakeClock.uninstall(); fakeTimersActive = false }
          vi.unstubAllGlobals()
        })
    }
    return base(...args, wrapped)
  }
  call.skip = base.skip
  call.todo = base.todo
  call.only = base.only
  call.skipIf = condition => (condition ? base.skip : base)
  call.each = table => (name, fn) => {
    for (const row of table) {
      const values = Array.isArray(row) ? [...row] : [row]
      const queue = [...values]
      const title = String(name).replace(/%[sdijoO]/g, () => show(queue.shift()))
      base(title, () => fn(...values))
    }
  }
  call.runIf = condition => (condition ? base : base.skip)
  return call
}

export const test = conditional(nodeTest)
export const it = test
export const describe = conditional(nodeTest.describe)
export const beforeEach = nodeTest.beforeEach
export const afterEach = nodeTest.afterEach
export const beforeAll = nodeTest.beforeAll
export const afterAll = nodeTest.afterAll

// 自己的假时钟：node:test 的 mock.timers 在「同一进程跑多个测试文件」时会跟别的文件抢全局定时器，
// 表现是 advance 之后回调永远不触发。这里只接管 setTimeout / setInterval / Date.now 三样，
// 语义与 vitest 的 advanceTimersByTimeAsync 一致：按时间顺序逐个触发，并在每次触发后让出微任务。
const fakeClock = (() => {
  let installed = false
  let now = 0
  let nextId = 1
  const timers = new Map()
  let saved = null
  const realSetTimeout = globalThis.setTimeout.bind(globalThis)
  const RealDate = globalThis.Date
  class FakeDate extends RealDate {
    constructor(...args) { super(...(args.length === 0 ? [now] : args)) }
    static now() { return now }
  }
  const schedule = (callback, delay, args, interval) => {
    const id = nextId
    nextId += 1
    timers.set(id, { at: now + Math.max(0, Number(delay) || 0), callback, args, interval })
    return id
  }
  const early = () => {
    let found
    for (const [id, timer] of timers) if (found === undefined || timer.at < found[1].at) found = [id, timer]
    return found
  }
  const flush = async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve() }
  return {
    install() {
      if (installed) return
      installed = true
      now = 0
      timers.clear()
      saved = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval, Date: globalThis.Date, view: globalThis.window }
      const patch = {
        setTimeout: (callback, delay, ...args) => schedule(callback, delay, args, false),
        clearTimeout: id => { timers.delete(id) },
        setInterval: (callback, delay, ...args) => schedule(callback, delay, args, true),
        clearInterval: id => { timers.delete(id) },
        Date: FakeDate,
      }
      for (const [key, value] of Object.entries(patch)) {
        Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
        const view = saved.view
        if (view !== undefined && view !== globalThis) {
          try { Object.defineProperty(view, key, { value, configurable: true, writable: true }) } catch {}
        }
      }
    },
    uninstall() {
      if (!installed) return
      installed = false
      for (const key of ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date']) {
        Object.defineProperty(globalThis, key, { value: saved[key], configurable: true, writable: true })
        const view = saved.view
        if (view !== undefined && view !== globalThis) {
          try { Object.defineProperty(view, key, { value: saved[key], configurable: true, writable: true }) } catch {}
        }
      }
      timers.clear()
    },
    async advance(milliseconds) {
      const target = now + milliseconds
      // 顺序很关键：先让微任务跑完再挑定时器。被测代码常常是「promise 链里才去 setTimeout」，
      // 如果先把虚拟时间一把推到 target，那条链挂上的 3000ms 就永远落在窗口之外。
      for (let guard = 0; guard < 10000; guard += 1) {
        await flush()
        const next = early()
        if (next === undefined || next[1].at > target) break
        const [id, timer] = next
        now = Math.max(now, timer.at)
        if (timer.interval) timers.set(id, { ...timer, at: timer.at + Math.max(1, timer.at - timer.at + (timer.interval === true ? 1 : 1)) })
        else timers.delete(id)
        timer.callback(...timer.args)
      }
      now = target
      await flush()
    },
  }
})()

const mocks = new Set()
let fakeTimersActive = false
const finishers = []

/** vitest 的 onTestFinished：把回调排进当前用例的收尾队列。 */
export function onTestFinished(callback) {
  finishers.push(callback)
}
const stubbed = new Map()

function fail(message) {
  const error = new Error(message)
  error.name = 'AssertionError'
  throw error
}

function show(value) {
  try { return JSON.stringify(value) } catch { return String(value) }
}

function partialMatch(actual, expected) {
  if (expected !== null && typeof expected === 'object' && expected.__asymmetric === true) return expected.matches(actual)
  if (isDeepStrictEqual(actual, expected)) return true
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && actual.length === expected.length && expected.every((item, index) => partialMatch(actual[index], item))
  }
  if (expected !== null && typeof expected === 'object') {
    if (actual === null || typeof actual !== 'object') return false
    return Object.keys(expected).every(key => partialMatch(actual[key], expected[key]))
  }
  return false
}

function withoutUndefined(value) {
  if (Array.isArray(value)) return value.map(withoutUndefined)
  if (value === null || typeof value !== 'object') return value
  const entries = Object.entries(value).filter(([, item]) => item !== undefined)
  return Object.fromEntries(entries.map(([key, item]) => [key, withoutUndefined(item)]))
}

function equalLoose(actual, expected) {
  return equalWithMatchers(withoutUndefined(actual), withoutUndefined(expected))
}

function equalWithMatchers(actual, expected) {
  if (expected !== null && typeof expected === 'object' && expected.__asymmetric === true) return expected.matches(actual)
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && actual.length === expected.length && expected.every((item, index) => equalWithMatchers(actual[index], item))
  }
  if (expected !== null && typeof expected === 'object') {
    if (actual === null || typeof actual !== 'object') return false
    const expectedKeys = Object.keys(expected)
    const actualKeys = Object.keys(actual)
    if (expectedKeys.length !== actualKeys.length) return false
    return expectedKeys.every(key => equalWithMatchers(actual[key], expected[key]))
  }
  return Object.is(actual, expected)
}

function throwsMatcher(error, expected) {
  if (expected === undefined) return null
  if (expected !== null && typeof expected === 'object' && expected.__asymmetric === true) return expected.matches(error) ? null : '抛出的错误不匹配 ' + String(expected)
  if (typeof expected === 'string') return String(error?.message ?? '').includes(expected) ? null : '抛出的消息里没有 ' + expected + '，实际 ' + String(error?.message)
  if (expected instanceof RegExp) return expected.test(String(error?.message ?? '')) ? null : '抛出的消息不匹配 ' + String(expected) + '，实际 ' + String(error?.message)
  return error instanceof expected ? null : '抛出的不是 ' + expected.name + '，实际 ' + show(error)
}

function resolvePath(target, path) {
  let value = target
  for (const part of String(path).split('.')) {
    if (value === null || value === undefined) return { found: false, value: undefined }
    if (!Object.prototype.hasOwnProperty.call(Object(value), part)) return { found: false, value: undefined }
    value = value[part]
  }
  return { found: true, value }
}

function describeCall(fn) {
  const calls = fn?.mock?.calls ?? []
  return calls.map(call => show(call)).join(' | ') || '（一次都没调）'
}

const matchers = {
  toBe: (actual, expected) => (Object.is(actual, expected) ? null : '期望 ' + show(expected) + '，实际 ' + show(actual)),
  toEqual: (actual, expected) => (equalLoose(actual, expected) ? null : '期望 ' + show(expected) + '，实际 ' + show(actual)),
  toStrictEqual: (actual, expected) => (isDeepStrictEqual(actual, expected) ? null : '期望 ' + show(expected) + '，实际 ' + show(actual)),
  toMatchObject: (actual, expected) => (partialMatch(actual, expected) ? null : '期望包含 ' + show(expected) + '，实际 ' + show(actual)),
  toContain: (actual, expected) => (actual !== undefined && actual !== null && typeof actual.includes === 'function' && actual.includes(expected) ? null : '期望包含 ' + show(expected) + '，实际 ' + show(actual)),
  toContainEqual: (actual, expected) => (Array.isArray(actual) && actual.some(item => isDeepStrictEqual(item, expected)) ? null : '期望含有一项 ' + show(expected) + '，实际 ' + show(actual)),
  toHaveLength: (actual, expected) => (actual !== undefined && actual !== null && actual.length === expected ? null : '期望长度 ' + expected + '，实际 ' + show(actual)),
  toHaveProperty: (actual, path, ...rest) => {
    const resolved = resolvePath(actual, path)
    if (!resolved.found) return '缺少属性 ' + path
    if (rest.length === 0) return null
    return isDeepStrictEqual(resolved.value, rest[0]) ? null : '属性 ' + path + ' 期望 ' + show(rest[0]) + '，实际 ' + show(resolved.value)
  },
  toBeTruthy: actual => (actual ? null : '期望为真，实际 ' + show(actual)),
  toBeFalsy: actual => (!actual ? null : '期望为假，实际 ' + show(actual)),
  toBeUndefined: actual => (actual === undefined ? null : '期望 undefined，实际 ' + show(actual)),
  toBeDefined: actual => (actual !== undefined ? null : '期望有值，实际 undefined'),
  toBeNull: actual => (actual === null ? null : '期望 null，实际 ' + show(actual)),
  toBeInstanceOf: (actual, expected) => (actual instanceof expected ? null : '期望是 ' + expected.name + '，实际 ' + show(actual)),
  toBeTypeOf: (actual, expected) => (typeof actual === expected ? null : '期望类型 ' + expected + '，实际 ' + typeof actual),
  toBeCloseTo: (actual, expected, digits = 2) => (Math.abs(actual - expected) < 0.5 * Math.pow(10, -digits) ? null : '期望约等于 ' + expected + '，实际 ' + actual),
  toBeGreaterThan: (actual, expected) => (actual > expected ? null : '期望大于 ' + expected + '，实际 ' + actual),
  toBeGreaterThanOrEqual: (actual, expected) => (actual >= expected ? null : '期望不小于 ' + expected + '，实际 ' + actual),
  toBeLessThan: (actual, expected) => (actual < expected ? null : '期望小于 ' + expected + '，实际 ' + actual),
  toBeLessThanOrEqual: (actual, expected) => (actual <= expected ? null : '期望不大于 ' + expected + '，实际 ' + actual),
  toMatch: (actual, expected) => {
    const matched = expected instanceof RegExp ? expected.test(String(actual)) : String(actual).includes(String(expected))
    return matched ? null : '期望匹配 ' + String(expected) + '，实际 ' + show(actual)
  },
  toThrow: (actual, expected) => {
    try { actual() } catch (error) {
      return throwsMatcher(error, expected)
    }
    return '期望抛出异常，实际没有'
  },
  toThrowError: (actual, expected) => matchers.toThrow(actual, expected),
  toHaveBeenCalled: actual => ((actual?.mock?.calls?.length ?? 0) > 0 ? null : '期望被调用过，实际没有'),
  toHaveBeenCalledTimes: (actual, expected) => ((actual?.mock?.calls?.length ?? 0) === expected ? null : '期望调用 ' + expected + ' 次，实际 ' + describeCall(actual)),
  toHaveBeenCalledOnce: actual => ((actual?.mock?.calls?.length ?? 0) === 1 ? null : '期望调用一次，实际 ' + describeCall(actual)),
  toHaveBeenCalledWith: (actual, ...args) => ((actual?.mock?.calls ?? []).some(call => equalLoose(call, args)) ? null : '期望调用参数含 ' + show(args) + '，实际 ' + describeCall(actual)),
  toHaveBeenLastCalledWith: (actual, ...args) => {
    const calls = actual?.mock?.calls ?? []
    if (calls.length === 0) return '期望被调用过，实际没有'
    return equalLoose(calls[calls.length - 1], args) ? null : '最后一次调用参数期望 ' + show(args) + '，实际 ' + show(calls[calls.length - 1])
  },
  toHaveBeenCalledExactlyOnceWith: (actual, ...args) => {
    const calls = actual?.mock?.calls ?? []
    if (calls.length !== 1) return '期望恰好调用一次，实际 ' + describeCall(actual)
    return equalLoose(calls[0], args) ? null : '期望调用参数 ' + show(args) + '，实际 ' + show(calls[0])
  },
}

function expectation(actual, negated) {
  const api = {}
  for (const [name, check] of Object.entries(matchers)) {
    api[name] = (...args) => {
      const problem = check(actual, ...args)
      if (negated) {
        if (problem === null) fail('not.' + name + ' 失败：实际 ' + show(actual))
        return
      }
      if (problem !== null) fail(name + ' 失败：' + problem)
    }
  }
  // 惰性求值：.not / .resolves / .rejects 再套一层 expectation，预先构建会无限递归。
  Object.defineProperty(api, 'not', { get: () => expectation(actual, !negated) })
  Object.defineProperty(api, 'resolves', { get: () => promiseExpectation(actual, false, negated) })
  Object.defineProperty(api, 'rejects', { get: () => promiseExpectation(actual, true, negated) })
  return api
}

function promiseExpectation(promise, expectRejection, negated) {
  const api = {}
  for (const [name, check] of Object.entries(matchers)) {
    api[name] = async (...args) => {
      let value
      try {
        value = await promise
      } catch (error) {
        if (!expectRejection) fail('期望 promise 成功，实际抛出 ' + String(error?.message ?? error))
        const problem = name === 'toThrow' || name === 'toThrowError'
          ? throwsMatcher(error, ...args)
          : check(error, ...args)
        if (problem !== null) fail('rejects.' + name + ' 失败：' + problem)
        return
      }
      if (expectRejection) fail('期望 promise 失败，实际成功：' + show(value))
      const problem = check(value, ...args)
      if (negated ? problem === null : problem !== null) fail('resolves.' + name + ' 失败：' + (problem ?? show(value)))
    }
  }
  return api
}

export function expect(actual) {
  return expectation(actual, false)
}

expect.objectContaining = (expected) => ({ __asymmetric: true, matches: (actual) => partialMatch(actual, expected), toString: () => 'objectContaining(' + show(expected) + ')' })
expect.arrayContaining = (expected) => ({ __asymmetric: true, matches: (actual) => Array.isArray(actual) && expected.every(item => actual.some(entry => isDeepStrictEqual(entry, item))), toString: () => 'arrayContaining(' + show(expected) + ')' })
expect.any = (ctor) => ({ __asymmetric: true, matches: (actual) => (ctor === String ? typeof actual === 'string' : ctor === Number ? typeof actual === 'number' : actual instanceof ctor) })

function createMock(implementation) {
  let impl = implementation
  const record = { calls: [], results: [], instances: [] }
  const fn = function (...args) {
    record.calls.push(args)
    record.instances.push(this)
    try {
      const value = impl === undefined ? undefined : impl.apply(this, args)
      record.results.push({ type: 'return', value })
      return value
    } catch (error) {
      record.results.push({ type: 'throw', value: error })
      throw error
    }
  }
  fn.mock = record
  fn.mockImplementation = (next) => { impl = next; return fn }
  fn.mockReturnValue = (value) => { impl = () => value; return fn }
  fn.mockResolvedValue = (value) => { impl = () => Promise.resolve(value); return fn }
  fn.mockRejectedValue = (error) => { impl = () => Promise.reject(error); return fn }
  fn.mockResolvedValueOnce = (value) => {
    const previous = impl
    impl = () => { impl = previous; return Promise.resolve(value) }
    return fn
  }
  fn.mockRejectedValueOnce = (error) => {
    const previous = impl
    impl = () => { impl = previous; return Promise.reject(error) }
    return fn
  }
  fn.mockClear = () => { record.calls.length = 0; record.results.length = 0; record.instances.length = 0; return fn }
  fn.mockReset = () => { fn.mockClear(); impl = undefined; return fn }
  fn.mockRestore = () => fn
  mocks.add(fn)
  return fn
}

function waitFor(callback, options = {}) {
  const timeout = options.timeout ?? 1000
  const interval = options.interval ?? 10
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const attempt = () => {
      Promise.resolve()
        .then(callback)
        .then(value => resolve(value))
        .catch(error => {
          if (Date.now() - started >= timeout) reject(error)
          else setTimeout(attempt, interval)
        })
    }
    attempt()
  })
}

export const vi = {
  hoisted: factory => factory(),
  fn: implementation => createMock(implementation),
  spyOn(object, key, access) {
    if (access === 'get' || access === 'set') {
      const descriptor = Object.getOwnPropertyDescriptor(object, key) ?? Object.getOwnPropertyDescriptor(Object.getPrototypeOf(object), key)
      const original = descriptor[access]
      const spy = createMock(function (...args) { return original.apply(this, args) })
      Object.defineProperty(object, key, { configurable: true, get: descriptor.get, set: descriptor.set, [access]: spy })
      spy.mockRestore = () => { Object.defineProperty(object, key, descriptor); return spy }
      return spy
    }
    const original = object[key]
    const spy = createMock((...args) => original.apply(object, args))
    object[key] = spy
    spy.mockRestore = () => { object[key] = original; return spy }
    return spy
  },
  stubGlobal(name, value) {
    if (!stubbed.has(name)) stubbed.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
    // jsdom 的 window 是另一个对象：不同时写一份，`'x' in window` 看不见桩。
    const view = globalThis.window
    if (view !== undefined && view !== globalThis && typeof view === 'object') {
      try { Object.defineProperty(view, name, { value, configurable: true, writable: true }) } catch {}
    }
  },
  unstubAllGlobals() {
    for (const [name, descriptor] of stubbed) {
      if (descriptor === undefined) delete globalThis[name]
      else Object.defineProperty(globalThis, name, descriptor)
    }
    for (const name of stubbed.keys()) {
      const view = globalThis.window
      if (view !== undefined && view !== globalThis && typeof view === 'object') { try { delete view[name] } catch {} }
    }
    stubbed.clear()
  },
  restoreAllMocks() { for (const fn of mocks) fn.mockRestore?.() },
  clearAllMocks() { for (const fn of mocks) fn.mockClear?.() },
  waitFor,
  useFakeTimers() { fakeTimersActive = true; fakeClock.install() },
  useRealTimers() { fakeTimersActive = false; fakeClock.uninstall() },
  advanceTimersByTimeAsync: milliseconds => fakeClock.advance(milliseconds),
}