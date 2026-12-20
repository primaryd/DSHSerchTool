import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SKILL_REL = 'skills/web-search-craft/SKILL.md'
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8')

test('web-search-craft skill ships in the plugin repo with valid frontmatter and rules', () => {
  const path = join(ROOT, SKILL_REL)
  assert.ok(existsSync(path), 'skills/web-search-craft/SKILL.md should exist')
  const skill = readFileSync(path, 'utf8')
  assert.match(skill, /^---\nname: web-search-craft\ndescription: .+\n---\n/)
  for (const needle of ['铁律一', '铁律二', 'search_alias', 'dsh-web-search-lightpanda', 'web_search', 'web_fetch']) {
    assert.ok(skill.includes(needle), `skill should mention ${needle}`)
  }
  assert.match(skill, /skills\/web-search-craft\/SKILL\.md/)
  assert.match(skill, /~\/\.dsh\/skills/)
})

test('package.json ships skills and README documents the bundled skill', () => {
  const pkg = JSON.parse(read('package.json'))
  assert.match(pkg.version, /^3\.3\.\d+$/)
  assert.ok(pkg.files.includes('skills'), 'package.json files should include "skills"')
  const readme = read('README.md')
  assert.match(readme, /## 配套 Skill/)
  assert.ok(readme.includes('`skills/web-search-craft/SKILL.md`'))
  assert.ok(readme.includes('cp -r skills/web-search-craft ~/.dsh/skills/'))
  assert.ok(readme.includes('[skills/web-search-craft/SKILL.md](skills/web-search-craft/SKILL.md)'))
})

test('iteration table, docs index and release plan include the skill round', () => {
  const readme = read('README.md')
  assert.match(readme, /\| \*\*R10\*\* \|/)
  assert.match(readme, /\[docs\/r10-skill\.md\]\(docs\/r10-skill\.md\)/)
  assert.match(readme, /397 条测试 \/ 377 通过 \/ 0 失败 \/ 20 todo/)
  const releases = read('docs/releases/README.md')
  assert.match(releases, /round-10/)
  assert.match(releases, /5 个版本/)
  const plan = read('scripts/publish-releases.mjs')
  assert.match(plan, /tag: 'round-10'/)
})
