#!/usr/bin/env node
// Publish the prepared GitHub Releases for this repository.
//
// Usage:
//   GITHUB_TOKEN=... node scripts/publish-releases.mjs [--dry-run] [--update] [--draft]
//                                                     [--tag round-10] [--repo owner/repo]
//
// Token: classic PAT with `repo`, or fine-grained PAT with Contents: read/write
// (Metadata: read). Without a token only --dry-run works.
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const API = 'https://api.github.com'
const RELEASES = [
  {
    tag: 'round-4',
    name: 'Round 4 — 360 调度与 47 条质量评测基线',
    file: 'docs/releases/round-4.md',
    latest: false,
  },
  {
    tag: 'round-7',
    name: 'Round 7 — 搜索质量里程碑：评测口径 v2、问句改写与诚实低置信',
    file: 'docs/releases/round-7.md',
    latest: false,
  },
  {
    tag: 'round-8',
    name: 'v3.2.0 (round-8) — Provider 模式接管 web_search / web_fetch、360 双端点、Playwright 可选化',
    file: 'docs/releases/round-8.md',
    latest: false,
  },
  {
    tag: 'round-9',
    name: 'v3.3.0 (round-9) — 专名别名内化与 search_alias 工具',
    file: 'docs/releases/round-9.md',
    latest: false,
  },
  {
    tag: 'round-10',
    name: 'v3.3.1 (round-10) — 把 web-search-craft Skill 收进插件仓库',
    file: 'docs/releases/round-10.md',
    latest: true,
  },
]

function usage() {
  console.log(`Usage: GITHUB_TOKEN=... node scripts/publish-releases.mjs [options]

Options:
  --dry-run        Preview only; no API write calls (no token required)
  --update         Update the title/body of existing Releases instead of skipping
  --draft          Create new Releases as drafts
  --tag <tag>      Only process one tag (round-4|round-7|round-8|round-9|round-10)
  --repo <owner/repo>  Override repository (default: primaryd/DSHSerchTool)
  -h, --help       Show this help`)
}

function parseArgs(argv) {
  const opts = { dryRun: false, update: false, draft: false, tag: null, repo: null }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--dry-run') opts.dryRun = true
    else if (a === '--update') opts.update = true
    else if (a === '--draft') opts.draft = true
    else if (a === '-h' || a === '--help') { usage(); process.exit(0) }
    else if (a === '--tag') { opts.tag = argv[++i] ?? '' }
    else if (a.startsWith('--tag=')) opts.tag = a.slice('--tag='.length)
    else if (a === '--repo') { opts.repo = argv[++i] ?? '' }
    else if (a.startsWith('--repo=')) opts.repo = a.slice('--repo='.length)
    else { console.error(`Unknown argument: ${a}`); usage(); process.exit(2) }
  }
  return opts
}

const opts = parseArgs(process.argv.slice(2))
const repo = opts.repo || process.env.GITHUB_REPO || 'primaryd/DSHSerchTool'
const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || ''

if (opts.tag && !RELEASES.some((r) => r.tag === opts.tag)) {
  console.error(`Unknown tag: ${opts.tag}. Known: ${RELEASES.map((r) => r.tag).join(', ')}`)
  process.exit(2)
}
if (!opts.dryRun && !token) {
  console.error('Missing GITHUB_TOKEN (or GH_TOKEN).')
  console.error('Create a classic PAT with `repo`, or a fine-grained PAT with Contents read/write, then re-run.')
  console.error('Or publish from the GitHub page using the files in docs/releases/.')
  process.exit(2)
}

async function api(method, path, body) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'DSHSerchTool-release-publisher',
  }
  if (token) headers.Authorization = `Bearer ${token}`
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(`${API}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  let data = null
  if (text) {
    try { data = JSON.parse(text) } catch { data = text }
  }
  return { status: res.status, data }
}

function describeError(step, result) {
  const msg = result?.data?.message || (typeof result?.data === 'string' ? result.data : JSON.stringify(result?.data))
  return `${step} failed: HTTP ${result.status}${msg ? ` — ${msg}` : ''}`
}

const selected = RELEASES.filter((r) => !opts.tag || r.tag === opts.tag)
const results = []

for (const rel of selected) {
  const file = join(ROOT, rel.file)
  if (!existsSync(file)) {
    console.error(`Missing release notes file: ${rel.file}`)
    process.exit(2)
  }
  const body = await readFile(file, 'utf8')
  if (!body.trim()) {
    console.error(`Empty release notes file: ${rel.file}`)
    process.exit(2)
  }

  const existing = await api('GET', `/repos/${repo}/releases/tags/${encodeURIComponent(rel.tag)}`)
  let action = 'create'
  let releaseId = null
  if (existing.status === 200) {
    action = opts.update ? 'update' : 'skip'
    releaseId = existing.data?.id ?? null
  } else if (existing.status !== 404) {
    console.error(describeError(`lookup ${rel.tag}`, existing))
    console.error('Check GITHUB_TOKEN scope / rate limit, then retry.')
    process.exit(1)
  }

  const payload = { name: rel.name, body }
  if (opts.draft) payload.draft = true
  if (action === 'create') {
    payload.tag_name = rel.tag
    payload.prerelease = false
    payload.make_latest = !opts.draft && rel.latest ? 'true' : 'false'
    if (!opts.draft) payload.draft = false
  } else if (action === 'update') {
    payload.make_latest = rel.latest ? 'true' : 'false'
  }

  if (opts.dryRun) {
    console.log(`[dry-run] ${action} ${rel.tag} (${body.length} chars) — ${rel.name}`)
    results.push({ tag: rel.tag, action, dryRun: true })
    continue
  }

  if (action === 'skip') {
    const url = existing.data?.html_url || `https://github.com/${repo}/releases/tag/${rel.tag}`
    console.log(`skip   ${rel.tag} — already published: ${url}`)
    results.push({ tag: rel.tag, action, url })
    continue
  }

  let res
  if (action === 'create') {
    res = await api('POST', `/repos/${repo}/releases`, payload)
  } else {
    res = await api('PATCH', `/repos/${repo}/releases/${releaseId}`, payload)
  }
  if (res.status !== 200 && res.status !== 201) {
    console.error(describeError(`${action} ${rel.tag}`, res))
    process.exit(1)
  }
  const url = res.data?.html_url || `https://github.com/${repo}/releases/tag/${rel.tag}`
  console.log(`${action.padEnd(6)} ${rel.tag} — ${url}${res.data?.draft ? ' (draft)' : ''}`)
  results.push({ tag: rel.tag, action, url, draft: Boolean(res.data?.draft) })
}

console.log(`done: ${results.filter((r) => r.action !== 'skip').length} changed, ${results.filter((r) => r.action === 'skip').length} skipped, repo=${repo}`)
