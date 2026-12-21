/**
 * Query aliases for DSHSerchTool: A-B / dotted proper nouns that search engines split badly.
 *
 * `Counter-Strike`, `Node.js` and `GPT-4` are the exact cases web-search-craft's first
 * rule names: the engine breaks the token at the hyphen/dot and answers a dictionary page
 * or an unrelated stem. Rewriting them to their common written form (`CSGO`, `NodeJS`,
 * `GPT4`) before the request is a deterministic fix that belongs in the plugin, not in
 * every agent's prompt.
 *
 * The built-in table is read-only and always available. A model can add aliases it
 * verified itself through the `search_alias` tool; those model rules start as `pending`,
 * are promoted on their first successful search and are disabled after repeated
 * failures. The skill keeps the judgment-heavy rules (when to shorten, which official
 * site to prefer, what to do with an empty answer).
 *
 * Storage: a small SQLite file (`WEB_SEARCH_ALIAS_DB`, default
 * `~/.local/share/dsh-web-search-lightpanda/aliases.db`). If `node:sqlite` is missing or
 * the database is damaged, the built-in seed still applies and model rules live in
 * memory for the current process — search never fails because of aliases.
 */
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'

const require = createRequire(import.meta.url)

const ALIAS_DB_PATH = process.env.WEB_SEARCH_ALIAS_DB
  ?? join(homedir(), '.local/share/dsh-web-search-lightpanda/aliases.db')
const ALIAS_TOOL_NAME = 'search_alias'
const ALIAS_MAX_MODEL_RULES = 500
const ALIAS_ADD_WINDOW_MS = 60 * 1000
const ALIAS_ADD_LIMIT = 30
const ALIAS_MODEL_PRIORITY = 80

/** Built-in, read-only seed: verified hyphen/dot proper nouns with a better query form. */
const SEED_ALIAS_RULES = [
  { from: 'Counter-Strike 2', to: 'CS2', priority: 110 },
  { from: 'Counter-Strike', to: 'CSGO', priority: 100 },
  { from: 'CS:GO', to: 'CSGO', priority: 100 },
  { from: 'GPT-4o', to: 'GPT4o', priority: 100 },
  { from: 'GPT-4', to: 'GPT4', priority: 90 },
  { from: 'Node.js', to: 'NodeJS', priority: 90 },
  { from: 'Vue.js', to: 'Vue3', priority: 90 },
  { from: 'Next.js', to: 'NextJS', priority: 85 },
  { from: 'React.js', to: 'ReactJS', priority: 85 },
  { from: 'Three.js', to: 'ThreeJS', priority: 85 },
]

let aliasDb
let aliasDbFailed = false
const aliasMemoryRules = []
let aliasMemoryNextId = 1
const aliasAddTimes = []
const aliasExactCache = new Map()
const aliasStatements = new Map()
let aliasRulesCache
let aliasRulesVersion
let aliasMatcherCache
let aliasMatcherRules

function escapeAliasRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Case-insensitive exact match for one rule, used to name the winning alternative. */
function aliasExactRegex(from) {
  return aliasExactCache.get(from)
    ?? aliasExactCache.set(from, new RegExp(`^${escapeAliasRegex(from)}$`, 'i')).get(from)
}

function invalidateAliasRulesCache() {
  aliasRulesCache = undefined
  aliasRulesVersion = undefined
  aliasMatcherCache = undefined
  aliasMatcherRules = undefined
}

/** SQLite bumps data_version when another connection commits; prepare it once per file. */
function aliasDataVersion() {
  try {
    return preparedAliasStatement('PRAGMA data_version')?.get()?.data_version
  } catch {
    return undefined
  }
}

/** Compile each SQL statement once per connection; sequential use needs no re-prepare. */
function preparedAliasStatement(sql) {
  const db = getAliasDb()
  if (!db) return undefined
  if (!aliasStatements.has(sql)) aliasStatements.set(sql, db.prepare(sql))
  return aliasStatements.get(sql)
}

function normalizeAliasRow(row) {
  return {
    id: Number(row.id),
    from: String(row.from_term),
    to: String(row.to_term),
    priority: Number(row.priority),
    status: String(row.status),
    source: String(row.source),
    evidence: String(row.evidence ?? ''),
    hits: Number(row.hits ?? 0),
    successes: Number(row.successes ?? 0),
    failures: Number(row.failures ?? 0),
  }
}

function getAliasDb() {
  if (aliasDb) return aliasDb
  if (aliasDbFailed) return undefined
  try {
    const { DatabaseSync } = require('node:sqlite')
    const { mkdirSync } = require('node:fs')
    const { dirname } = require('node:path')
    mkdirSync(dirname(ALIAS_DB_PATH), { recursive: true })
    const db = new DatabaseSync(ALIAS_DB_PATH)
    db.exec('PRAGMA journal_mode=WAL')
    db.exec('PRAGMA synchronous=NORMAL')
    db.exec(`
      CREATE TABLE IF NOT EXISTS search_aliases (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        from_term TEXT NOT NULL,
        to_term TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'alias',
        priority INTEGER NOT NULL DEFAULT 50,
        status TEXT NOT NULL DEFAULT 'active',
        source TEXT NOT NULL DEFAULT 'model',
        evidence TEXT NOT NULL DEFAULT '',
        hits INTEGER NOT NULL DEFAULT 0,
        successes INTEGER NOT NULL DEFAULT 0,
        failures INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(from_term, to_term)
      )
    `)
    const now = new Date().toISOString()
    const seedInsert = db.prepare(`
      INSERT OR IGNORE INTO search_aliases
        (from_term, to_term, kind, priority, status, source, evidence, created_at, updated_at)
      VALUES (?, ?, 'alias', ?, 'active', 'seed', 'builtin', ?, ?)
    `)
    for (const rule of SEED_ALIAS_RULES) seedInsert.run(rule.from, rule.to, rule.priority, now, now)
    aliasDb = db
    return db
  } catch {
    aliasDbFailed = true
    return undefined
  }
}

/** All rules, ordered by priority; falls back to the in-code seed plus memory rules. */
function loadAliasRulesInternal() {
  const db = getAliasDb()
  if (aliasRulesCache !== undefined) {
    if (!db) return aliasRulesCache
    const version = aliasDataVersion()
    if (version !== undefined && version === aliasRulesVersion) return aliasRulesCache
  }
  let cacheFallback = !db
  if (db) {
    try {
      const rows = preparedAliasStatement('SELECT * FROM search_aliases ORDER BY priority DESC, length(from_term) DESC, id ASC').all()
      if (rows.length > 0) {
        aliasRulesCache = rows.map(normalizeAliasRow)
        aliasRulesVersion = aliasDataVersion()
        return aliasRulesCache
      }
      cacheFallback = true
    } catch {
      // A damaged database must not take search down: fall through to the built-in seed.
      aliasRulesCache = undefined
      aliasRulesVersion = undefined
    }
  }
  const fallback = SEED_ALIAS_RULES.map((rule, index) => ({
    id: -(index + 1),
    from: rule.from,
    to: rule.to,
    priority: rule.priority,
    status: 'active',
    source: 'seed',
    evidence: 'builtin',
    hits: 0,
    successes: 0,
    failures: 0,
  }))
  const rules = [...fallback, ...aliasMemoryRules.map(rule => ({ ...rule }))]
  if (!cacheFallback) return rules
  aliasRulesCache = rules
  aliasRulesVersion = db ? aliasDataVersion() : undefined
  return rules
}

/** Public view: a fresh copy each call, as before the internal cache existed. */
function loadAliasRules() {
  return loadAliasRulesInternal().map(rule => ({ ...rule }))
}

/**
 * One alternation regex for the active/pending rules. Rules are ordered by the same
 * precedence the old per-rule matcher sorted matches with (priority desc, longer `from`
 * first, active before pending, then load order), so the leftmost alternative at a
 * position is the rule the old sort would have picked there.
 */
function buildAliasMatcher(rules) {
  const ordered = rules
    .map((rule, index) => ({ rule, index }))
    .filter(({ rule }) => (rule.status === 'active' || rule.status === 'pending') && rule.from && rule.to)
    .sort((a, b) => b.rule.priority - a.rule.priority
      || b.rule.from.length - a.rule.from.length
      || (a.rule.status === 'active' ? 0 : 1) - (b.rule.status === 'active' ? 0 : 1)
      || a.index - b.index)
    .map(({ rule }) => rule)
  if (ordered.length === 0) return null
  const alternation = ordered.map(rule => escapeAliasRegex(rule.from)).join('|')
  return {
    rules: ordered,
    regex: new RegExp(`(?<![A-Za-z0-9])(?:${alternation})(?![A-Za-z0-9])`, 'gi'),
  }
}

function currentAliasMatcher() {
  const rules = loadAliasRulesInternal()
  if (aliasMatcherCache === undefined || aliasMatcherRules !== rules) {
    aliasMatcherCache = buildAliasMatcher(rules)
    aliasMatcherRules = rules
  }
  return aliasMatcherCache ?? undefined
}

/** Replace aliases in one non-operator segment; returns the applied rules in order. */
function applyAliasRulesToSegment(segment, matcher) {
  if (!segment || matcher === undefined) return { text: segment, applied: [] }
  const matches = []
  for (const match of segment.matchAll(matcher.regex)) {
    for (const rule of matcher.rules) {
      if (rule.from.length === match[0].length && aliasExactRegex(rule.from).test(match[0])) {
        matches.push({ start: match.index, end: match.index + match[0].length, rule })
        break
      }
    }
  }
  if (matches.length === 0) return { text: segment, applied: [] }
  let out = ''
  let pos = 0
  const applied = []
  for (const match of matches) {
    if (match.start < pos) continue
    out += segment.slice(pos, match.start) + match.rule.to
    pos = match.end
    applied.push({
      id: match.rule.id,
      from: match.rule.from,
      to: match.rule.to,
      source: match.rule.source,
      status: match.rule.status,
      priority: match.rule.priority,
    })
  }
  out += segment.slice(pos)
  return { text: out, applied }
}

/**
 * Rewrite a query before it is sent. `site:`/`filetype:`/`-term`/quoted spans are passed
 * through untouched, so an alias can never alter an operator's payload. `operatorRegex`
 * must be the caller's global search-operator regex (`SEARCH_OPERATOR_RE`).
 */
function applyQueryAliases(query, operatorRegex) {
  const text = typeof query === 'string' ? query : ''
  const matcher = currentAliasMatcher()
  if (!text || matcher === undefined) return { query: text, applied: [] }
  let out = ''
  let last = 0
  const applied = []
  const matches = operatorRegex ? [...text.matchAll(operatorRegex)] : []
  for (const match of matches) {
    const start = match.index
    const part = applyAliasRulesToSegment(text.slice(last, start), matcher)
    out += part.text + match[0]
    applied.push(...part.applied)
    last = start + match[0].length
  }
  const tail = applyAliasRulesToSegment(text.slice(last), matcher)
  out += tail.text
  applied.push(...tail.applied)
  return { query: out, applied }
}

function aliasAddRateLimited() {
  const now = Date.now()
  while (aliasAddTimes.length > 0 && now - aliasAddTimes[0] > ALIAS_ADD_WINDOW_MS) aliasAddTimes.shift()
  return aliasAddTimes.length >= ALIAS_ADD_LIMIT
}

/** Validate and record a model-verified alias. Returns `{ ok, message, rule? }`. */
function createAliasRule({ from, to, evidence } = {}) {
  const fromRaw = typeof from === 'string' ? from.trim().replace(/\s+/g, ' ') : ''
  const toRaw = typeof to === 'string' ? to.trim().replace(/\s+/g, ' ') : ''
  const evidenceRaw = typeof evidence === 'string' ? evidence.trim() : ''
  if (!fromRaw || !toRaw) return { ok: false, message: 'from 和 to 必填：from 是原始写法，to 是希望引擎看到的写法。' }
  if (fromRaw.length < 3 || fromRaw.length > 64) return { ok: false, message: 'from 长度需在 3–64 字符之间。' }
  if (!/[-.:]/.test(fromRaw)) {
    return { ok: false, message: 'from 必须包含连字符、点号或冒号之一（如 Counter-Strike、Node.js、CS:GO）。普通词或单个通用缩写（如 CS、AI）不要做成别名。' }
  }
  if (/["\n\r]/.test(fromRaw) || /^(?:site:|filetype:|[-!])/i.test(fromRaw)) {
    return { ok: false, message: 'from 不能是搜索运算符或包含引号/换行。' }
  }
  if (fromRaw.split(' ').length > 4) return { ok: false, message: 'from 最多 4 个词。' }
  if (toRaw.length > 48 || /["\n\r]/.test(toRaw) || /^(?:site:|filetype:|[-!])/i.test(toRaw) || toRaw.split(' ').length > 3) {
    return { ok: false, message: 'to 需是简短写法（≤48 字符、≤3 个词），不能是搜索运算符或包含引号/换行。' }
  }
  if (fromRaw.toLowerCase() === toRaw.toLowerCase()) {
    return { ok: false, message: 'from 与 to 相同，不需要别名。' }
  }
  if (evidenceRaw.length < 12) {
    return { ok: false, message: 'evidence 必填（至少 12 字符）：写清原查询与别名查询的对比结果，例如「原查询返回词典页；改为 CSGO Major 后 6/8 条切题」。' }
  }
  if (aliasAddRateLimited()) return { ok: false, message: '新增过于频繁，请稍后再试。' }
  const rules = loadAliasRules()
  const existing = rules.filter(rule => rule.from.toLowerCase() === fromRaw.toLowerCase())
  if (existing.length > 0) {
    const same = existing.find(rule => rule.to.toLowerCase() === toRaw.toLowerCase())
    if (same) {
      return { ok: true, message: `已存在相同别名 #${same.id}：${same.from} → ${same.to}（${same.status}/${same.source}），无需重复添加。`, rule: same }
    }
    return {
      ok: false,
      message: `from「${fromRaw}」已有映射：${existing.map(rule => `${rule.from} → ${rule.to}（${rule.source}/${rule.status}）`).join('；')}。不要覆盖已有别名；种子别名只读。`,
    }
  }
  const modelCount = rules.filter(rule => rule.source === 'model').length
  if (modelCount >= ALIAS_MAX_MODEL_RULES) {
    return { ok: false, message: `模型别名数量已达上限 ${ALIAS_MAX_MODEL_RULES}，请先停用不需要的别名。` }
  }
  const nowIso = new Date().toISOString()
  const db = getAliasDb()
  if (db) {
    try {
      const result = preparedAliasStatement(`
        INSERT INTO search_aliases
          (from_term, to_term, kind, priority, status, source, evidence, created_at, updated_at)
        VALUES (?, ?, 'alias', ?, 'pending', 'model', ?, ?, ?)
      `).run(fromRaw, toRaw, ALIAS_MODEL_PRIORITY, evidenceRaw, nowIso, nowIso)
      const id = Number(result.lastInsertRowid)
      aliasAddTimes.push(Date.now())
      invalidateAliasRulesCache()
      return {
        ok: true,
        message: `已记录为待确认别名 #${id}：${fromRaw} → ${toRaw}（pending）。它会在后续检索中被试用：首次成功命中后晋升 active；连续失败会被自动停用。可用 action=list 查看。`,
        rule: { id, from: fromRaw, to: toRaw, status: 'pending', source: 'model', priority: ALIAS_MODEL_PRIORITY, successes: 0, failures: 0 },
      }
    } catch (error) {
      return { ok: false, message: `写入别名数据库失败：${error?.message ?? error}` }
    }
  }
  const rule = {
    id: aliasMemoryNextId++,
    from: fromRaw,
    to: toRaw,
    priority: ALIAS_MODEL_PRIORITY,
    status: 'pending',
    source: 'model',
    evidence: evidenceRaw,
    hits: 0,
    successes: 0,
    failures: 0,
  }
  aliasMemoryRules.push(rule)
  aliasAddTimes.push(Date.now())
  invalidateAliasRulesCache()
  return {
    ok: true,
    message: `已记录为待确认别名 #${rule.id}：${fromRaw} → ${toRaw}（pending，当前数据库不可用，仅本次会话有效）。首次成功命中后晋升 active；连续失败会被自动停用。`,
    rule,
  }
}

/** Disable or re-enable a model rule. Seed rules are read-only. */
function setAliasRuleEnabled(id, enabled) {
  const numericId = Number(id)
  if (!Number.isInteger(numericId)) return { ok: false, message: '需要一个整数 id；先 action=list 查看。' }
  const rule = loadAliasRules().find(item => item.id === numericId)
  if (!rule) return { ok: false, message: `未找到 id=${numericId} 的别名；先 action=list 查看。` }
  if (rule.source === 'seed') {
    return { ok: false, message: `#${rule.id} 是内置 seed 别名，只读，不能停用或启用。` }
  }
  const db = getAliasDb()
  const nowIso = new Date().toISOString()
  if (db) {
    try {
      if (enabled) {
        preparedAliasStatement(`UPDATE search_aliases SET status = 'pending', successes = 0, failures = 0, updated_at = ? WHERE id = ? AND source = 'model'`).run(nowIso, numericId)
      } else {
        preparedAliasStatement(`UPDATE search_aliases SET status = 'disabled', updated_at = ? WHERE id = ? AND source = 'model'`).run(nowIso, numericId)
      }
    } catch (error) {
      return { ok: false, message: `更新别名数据库失败：${error?.message ?? error}` }
    }
  } else {
    const memory = aliasMemoryRules.find(item => item.id === numericId)
    if (!memory) return { ok: false, message: `未找到 id=${numericId} 的模型别名。` }
    if (enabled) {
      memory.status = 'pending'
      memory.successes = 0
      memory.failures = 0
    } else {
      memory.status = 'disabled'
    }
  }
  invalidateAliasRulesCache()
  return {
    ok: true,
    message: enabled
      ? `已重新启用别名 #${numericId}：${rule.from} → ${rule.to}（pending，计数已清零，重新试用）。`
      : `已停用别名 #${numericId}：${rule.from} → ${rule.to}。`,
  }
}

/**
 * Counters without correctness promises: a rule used in a search that ended healthy
 * gains a success; a pending rule that failed twice or an active model rule whose
 * failures clearly outnumber successes is disabled. Seed rules never auto-disable.
 * A rewrite-rescued answer counts as a failure for the alias: the alias alone was not
 * enough, so the model rule does not get promoted on borrowed credit.
 */
function recordAliasOutcome(applied, success) {
  if (!Array.isArray(applied) || applied.length === 0) return
  const seen = new Set()
  const nowIso = new Date().toISOString()
  const db = getAliasDb()
  for (const item of applied) {
    const key = `${item.id}|${item.from}|${item.to}`
    if (seen.has(key)) continue
    seen.add(key)
    if (db && Number.isInteger(item.id) && item.id > 0) {
      try {
        if (success) {
          preparedAliasStatement(`
            UPDATE search_aliases
            SET hits = hits + 1, successes = successes + 1, updated_at = ?,
                status = CASE WHEN source = 'model' AND status = 'pending' THEN 'active' ELSE status END
            WHERE id = ?
          `).run(nowIso, item.id)
        } else {
          preparedAliasStatement(`
            UPDATE search_aliases
            SET hits = hits + 1, failures = failures + 1, updated_at = ?,
                status = CASE
                  WHEN source = 'model' AND status = 'pending' AND failures + 1 >= 2 THEN 'disabled'
                  WHEN source = 'model' AND status = 'active' AND failures + 1 >= 3 AND failures + 1 > successes THEN 'disabled'
                  ELSE status END
            WHERE id = ?
          `).run(nowIso, item.id)
        }
        mirrorAliasOutcomeInCache(item.id, success)
      } catch {
        // Counting is best-effort; a statistics write must never fail a search.
      }
      continue
    }
    const memory = aliasMemoryRules.find(rule => rule.id === item.id)
    if (!memory) continue
    memory.hits += 1
    if (success) {
      memory.successes += 1
      if (memory.status === 'pending') memory.status = 'active'
    } else {
      memory.failures += 1
      if (memory.status === 'pending' && memory.failures >= 2) memory.status = 'disabled'
      else if (memory.status === 'active' && memory.failures >= 3 && memory.failures > memory.successes) memory.status = 'disabled'
    }
    mirrorAliasOutcomeInCache(item.id, success)
  }
}

/** Keep the cached rule view in step with a counter/status write without a DB reload. */
function mirrorAliasOutcomeInCache(itemId, success) {
  if (aliasRulesCache === undefined) return
  const cached = aliasRulesCache.find(rule => rule.id === itemId)
  if (!cached) return
  const previousStatus = cached.status
  cached.hits += 1
  if (success) {
    cached.successes += 1
    if (cached.source === 'model' && cached.status === 'pending') cached.status = 'active'
  } else {
    cached.failures += 1
    if (cached.source === 'model' && cached.status === 'pending' && cached.failures >= 2) cached.status = 'disabled'
    else if (cached.source === 'model' && cached.status === 'active' && cached.failures >= 3 && cached.failures > cached.successes) cached.status = 'disabled'
  }
  if (cached.status !== previousStatus) aliasMatcherCache = undefined
}

function aliasRulesView(rules) {
  return rules.map(rule => ({
    id: rule.id,
    from: rule.from,
    to: rule.to,
    status: rule.status,
    source: rule.source,
    priority: rule.priority,
    successes: rule.successes,
    failures: rule.failures,
  }))
}

function aliasToolList() {
  const rules = loadAliasRules()
  const counts = { seed: 0, model: 0, active: 0, pending: 0, disabled: 0 }
  for (const rule of rules) {
    counts[rule.source] = (counts[rule.source] ?? 0) + 1
    counts[rule.status] = (counts[rule.status] ?? 0) + 1
  }
  const shown = rules.slice(0, 100)
  const lines = shown.map(rule => `#${rule.id} ${rule.from} → ${rule.to} [${rule.status}/${rule.source}] 成功 ${rule.successes} / 失败 ${rule.failures}`)
  const header = `共 ${rules.length} 条别名（seed ${counts.seed} / model ${counts.model}；active ${counts.active} / pending ${counts.pending} / disabled ${counts.disabled}）。`
  const more = rules.length > shown.length ? `\n（仅显示前 ${shown.length} 条）` : ''
  return {
    ok: true,
    message: `${header}\n${lines.join('\n')}${more}\n提示：搜索前会自动改写命中的别名；模型新增的别名 pending 试用、命中成功后晋升，连续失败自动停用。`,
    rules: aliasRulesView(shown),
  }
}

const ALIAS_TOOL_DESCRIPTION = '管理搜索查询别名（仅限会破坏检索的连字符/点号专名，如 Counter-Strike、Node.js、GPT-4）。插件已内置常见别名的自动改写：Counter-Strike→CSGO、Counter-Strike 2→CS2、CS:GO→CSGO、Node.js→NodeJS、Vue.js→Vue3、Next.js→NextJS、React.js→ReactJS、Three.js→ThreeJS、GPT-4→GPT4、GPT-4o→GPT4o；本工具用于查看、新增模型自己验证过但尚未收录的别名，或停用模型新增的别名。只在证据明确时 add：原查询结果明显跑偏/为空，而别名写法能命中主题（例如原查询返回词典页，改成 CSGO Major 后结果切题）。不要记录普通同义词、泛指词或单个通用缩写（如 CS、AI），不要覆盖已有映射；种子别名只读。新增后别名进入 pending，在后续检索中试用，首次成功命中后晋升 active，连续失败会自动停用。'

/** Register the `search_alias` management tool when the Host exposes a tools service. */
function registerAliasTool(ctx) {
  let toolsService
  try {
    toolsService = typeof ctx.get === 'function' ? (ctx.get('tools') ?? ctx.tools) : ctx.tools
  } catch {
    toolsService = undefined
  }
  if (typeof toolsService?.register !== 'function') return undefined
  return toolsService.register({
    name: ALIAS_TOOL_NAME,
    description: ALIAS_TOOL_DESCRIPTION,
    parameters: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['add', 'list', 'disable', 'enable'],
          description: 'add 记录一个已验证别名（需 from/to/evidence）；list 查看全部；disable 停用模型新增的别名（需 id）；enable 重新启用模型别名（需 id）。',
        },
        from: { type: 'string', description: 'add 必填：原始写法，必须含连字符、点号或冒号，如 Counter-Strike、Node.js。' },
        to: { type: 'string', description: 'add 必填：替换写法，短且通用，如 CSGO、NodeJS。' },
        evidence: { type: 'string', description: 'add 必填：原查询与别名查询的对比证据，至少 12 字符，如「原查询返回词典页；改 CSGO Major 后 6/8 条切题」。' },
        id: { type: 'number', description: 'disable/enable 必填：别名 id（用 list 查看）。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'message'],
        properties: {
          ok: { type: 'boolean' },
          message: { type: 'string' },
          rules: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'from', 'to', 'status', 'source', 'priority', 'successes', 'failures'],
              properties: {
                id: { type: 'number' },
                from: { type: 'string' },
                to: { type: 'string' },
                status: { type: 'string' },
                source: { type: 'string' },
                priority: { type: 'number' },
                successes: { type: 'number' },
                failures: { type: 'number' },
              },
            },
          },
        },
      },
      render(_args, value) {
        return [{ type: 'text', text: value.message }]
      },
    },
    async execute(args) {
      const action = typeof args?.action === 'string' ? args.action.trim().toLowerCase() : ''
      if (action === 'list') return aliasToolList()
      if (action === 'add') return createAliasRule(args)
      if (action === 'disable') return setAliasRuleEnabled(args?.id, false)
      if (action === 'enable') return setAliasRuleEnabled(args?.id, true)
      return { ok: false, message: '未知 action；可用 add / list / disable / enable。' }
    },
  })
}

/** Test-only reset: drop the cached connection and in-memory fallback state. */
function __resetAliasStoreForTests() {
  try { aliasDb?.close?.() } catch {}
  aliasDb = undefined
  aliasStatements.clear()
  aliasDbFailed = false
  aliasMemoryRules.length = 0
  aliasMemoryNextId = 1
  aliasAddTimes.length = 0
  invalidateAliasRulesCache()
}

export {
  ALIAS_DB_PATH,
  ALIAS_TOOL_NAME,
  ALIAS_TOOL_DESCRIPTION,
  SEED_ALIAS_RULES,
  ALIAS_MAX_MODEL_RULES,
  loadAliasRules,
  applyQueryAliases,
  createAliasRule,
  setAliasRuleEnabled,
  recordAliasOutcome,
  registerAliasTool,
  aliasToolList,
  __resetAliasStoreForTests,
}
