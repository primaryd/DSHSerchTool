/**
 * Live probes for the fetch provider (not part of `node --test`; needs the network and
 * the Lightpanda CDP at 127.0.0.1:9222). Run: node test/live-probe.mjs
 *
 * Prints, per URL: elapsed ms, outcome (ok/error), status, content length, final URL and
 * error code. Used to record before/after numbers for the security-fetch workstream.
 */
import { createHarness } from './helpers.mjs'

const CONFIG = {
  timeoutMs: 30000,
  fetchTimeoutMs: 20000,
  maxConcurrency: 2,
  idleMs: 50,
  browserEngine: 'lightpanda',
  lightpandaCdpUrl: 'http://127.0.0.1:9222',
  lightpandaAutoStart: true,
  lightpandaBin: '/usr/local/bin/lightpanda',
  lightpandaFailThreshold: 3,
  lightpandaCooldownMs: 60000,
}

const TARGETS = process.argv.slice(2).length > 0
  ? process.argv.slice(2)
  : [
      'https://example.com/',
      'https://zh.wikipedia.org/wiki/%E5%86%B3%E7%AD%96%E6%A0%91',
      'https://example.com/definitely-missing-xyz-123',
      'http://127.0.0.1:3081/',
      'https://user:pw@example.com/',
      'http://169.254.169.254/latest/meta-data/',
      'https://news.ycombinator.com/',
    ]

const harness = createHarness(CONFIG)
try {
  for (const url of TARGETS) {
    const started = Date.now()
    try {
      const result = await harness.providers.fetch.fetch({ url })
      console.log(JSON.stringify({
        url,
        ms: Date.now() - started,
        outcome: 'ok',
        status: result.statusCode,
        kind: result.body.kind,
        chars: result.body.content.length,
        truncated: result.truncated,
        finalUrl: result.url,
        head: result.body.content.slice(0, 90).replace(/\s+/g, ' '),
      }))
    } catch (error) {
      console.log(JSON.stringify({
        url,
        ms: Date.now() - started,
        outcome: 'error',
        code: error?.code ?? null,
        message: String(error?.message ?? error).slice(0, 160),
        rawPlaywrightText: /Call log:|page\.goto:/.test(String(error?.message ?? '')),
      }))
    }
  }
} finally {
  await harness.dispose()
}
