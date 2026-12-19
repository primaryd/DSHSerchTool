/**
 * Shared test helpers for DSHSerchTool.
 *
 * The plugin is a single module with a small `apply(ctx, config)` entry point.
 * These helpers build a fake Cordis-like context, register the providers and
 * expose the registered providers/tools without touching the network unless a
 * test explicitly asks for it.
 */
import { apply } from '../index.js'

/** Default config used by unit tests: no network, no browser launch. */
export const TEST_CONFIG = {
  timeoutMs: 3000,
  fetchTimeoutMs: 3000,
  maxConcurrency: 2,
  idleMs: 50,
  browserEngine: 'lightpanda',
  lightpandaCdpUrl: 'http://127.0.0.1:9',
  lightpandaAutoStart: false,
  lightpandaBin: process.execPath, // existsSync-only check for available()
  lightpandaFailThreshold: 1,
  lightpandaCooldownMs: 1000,
}

/**
 * Create a fake Cordis context and apply the plugin to it.
 * @param {object} [config]
 * @param {{tools?: boolean, fetchProvider?: boolean}} [options]
 */
export function createHarness(config = {}, options = {}) {
  const providers = { search: null, fetch: null }
  const disposers = []
  const tools = []
  const ctx = {
    web: {
      registerSearchProvider(provider) {
        providers.search = provider
        return () => { providers.search = null }
      },
      registerFetchProvider: options.fetchProvider === false
        ? undefined
        : (provider) => {
            providers.fetch = provider
            return () => { providers.fetch = null }
          },
    },
    get(name) {
      if (name === 'tools' && options.tools !== false) {
        return {
          register(tool) {
            tools.push(tool)
            return () => {
              const i = tools.indexOf(tool)
              if (i >= 0) tools.splice(i, 1)
            }
          },
        }
      }
      return null
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') disposers.push(cleanup)
    },
    tools: null,
  }
  apply(ctx, { ...TEST_CONFIG, ...config })
  return {
    ctx,
    providers,
    tools,
    async dispose() {
      for (const cleanup of disposers.splice(0)) {
        try { await cleanup() } catch {}
      }
    },
  }
}

/** Build a minimal `Response`-like object for the mocked global fetch. */
export function textResponse(body, { status = 200, headers = {} } = {}) {
  const headerMap = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]))
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'ERR',
    headers: {
      get(name) { return headerMap.get(String(name).toLowerCase()) ?? null },
      getSetCookie() { return [] },
      [Symbol.iterator]() { return headerMap[Symbol.iterator]() },
    },
    async text() { return String(body) },
    async arrayBuffer() { return new TextEncoder().encode(String(body)).buffer },
    body: null,
    url: '',
  }
}

export function htmlResponse(html, init = {}) {
  return textResponse(html, { ...init, headers: { 'content-type': 'text/html; charset=utf-8', ...(init.headers || {}) } })
}

export function jsonResponse(value, init = {}) {
  return textResponse(JSON.stringify(value), { ...init, headers: { 'content-type': 'application/json', ...(init.headers || {}) } })
}

/**
 * Replace globalThis.fetch for the duration of a test. The handler receives
 * `(url, init)` and may return a Response-like object or a string (treated as
 * an HTML 200 response). Returns a restore function and the recorded calls.
 */
export function stubFetch(handler) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input?.url
    calls.push({ url, init })
    const result = await handler(url, init)
    if (result == null) throw new Error(`stubFetch: no response for ${url}`)
    return typeof result === 'string' ? htmlResponse(result) : result
  }
  return {
    calls,
    restore() { globalThis.fetch = original },
  }
}

/** Wait for `fn()` to become truthy, polling every `stepMs`. */
export async function waitFor(fn, { timeoutMs = 2000, stepMs = 10 } = {}) {
  const start = Date.now()
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() - start > timeoutMs) throw new Error('waitFor: timed out')
    await new Promise(resolve => setTimeout(resolve, stepMs))
  }
}

/** A result page fragment usable by parser tests. */
export function sampleSource(overrides = {}) {
  return { url: 'https://example.com/a', title: 'Example A', snippet: 'Snippet A', ...overrides }
}
