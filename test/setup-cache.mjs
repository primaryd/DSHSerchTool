/**
 * Isolate the persistent page cache for this test process.
 *
 * `index.js` reads `WEB_SEARCH_CACHE_DB` at module load time; importing this
 * module first (before `index.js`) points the cache at a fresh temporary file so
 * mocked-HTTP tests are not short-circuited by rows left by an earlier run.
 * `node --test` runs each test file in its own process, so this is process-local.
 */
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.WEB_SEARCH_CACHE_DB = join(
  tmpdir(),
  `dsh-web-search-test-${process.pid}-${Date.now()}.db`,
)
