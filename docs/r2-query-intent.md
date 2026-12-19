# R2 query-intent notes

Scope: query understanding only (`index.js` query-token / intent helpers). No changes to
`runSearch`, parsers, ranking core, cache, fetch or apply. All new helpers are exported
for deterministic tests; none of them are wired into `runSearch` by this workstream
except the existing `normalizeWeatherQuery` / `stripTimeTerms` call sites, which are
unchanged and automatically benefit from the stricter helpers.

## Weather intent

`normalizeWeatherQuery` now succeeds only for a *structural* weather query:

1. **Weather noun** present (`天气/气温/温度/降雨/雷阵雨/台风/雾霾/空气质量/紫外线/寒潮/…`).
2. **Media/work-title guard**: a multi-token query containing 电影/电视剧/小说/游戏/台词/
   歌词/战机/… is a title query, not a forecast — `天气之子 电影`, `台风 战机`,
   `台风 电影`, `寒潮 电影`, `雷阵雨 台词` are left untouched.
3. **Research/instrument/standard guard**: phenomenon + 传感器/原理/标准/路径/曲线/
   灯/杀菌/消毒/成因/治理 within one token is about the phenomenon itself —
   `空气质量 标准`, `温度传感器 原理`, `紫外线 灯`, `台风 路径` are left untouched.
4. **Place required**: a 2+ Han run (or a known city hint before a weather noun) that is
   not itself a weather noun or media word. Residues such as `之子`, `战机`, `电影`,
   `台词` are rejected, so the old `之子天气` / `战机天气` false positives cannot recur.

True positives still rewrite: `北京天气`, `北京 天气`, `天气 北京`, `上海 明天 温度`,
`杭州 空气质量`, `长沙明日天气`, `明天北京会下雨吗`, `北京 雷阵雨`, `上海 降温`.
City-less forecasts (`明天会下雨吗`) are left to the engine.

## Deictic and year handling (intended behaviour)

- `stripTimeTerms` removes standalone deictic tokens **and standalone 19xx/20xx years**
  only when at least one substantive topic term remains. `昨天 科技 头条` → `科技 头条`;
  `2026 最新 AI 模型` → `AI 模型` (最新 is also a deictic token).
- It refuses when the remainder is only stopwords/noise (`今天 新闻`, `今天 消息`) or
  when the query is a single fused name (`天气之子`) — names are never corrupted.
- `hasRecencyIntent(query)` exposes the recency signal for callers that want to keep
  recency in ranking after the year/time word has been stripped from the engine query.
- **Integration note for lead / core-bugs**: `runSearch` currently calls `stripTimeTerms`
  only after a drift check and does not use `hasRecencyIntent`. Engine-coverage measured
  `2026 最新 AI 模型` returning 10/10 calendar rows on both Bing index settings, while
  the stripped `最新 AI 模型` returns good AI-model pages. Wiring the year-strip path
  into `runSearch` is a call-site change outside this workstream's scope; the helper is
  ready and tested.

## Search operators

`extractSearchOperators` / `maskSearchOperators` keep `site:host`, `filetype:ext`,
quoted phrases and `-term` as single tokens through `queryTokens`, `splitQueryTerms`,
`keepRelevant` and `relevanceScore`. Operator payloads (`nodejs.org`, `pdf`, phrase
text, `term`) are what text matching looks for, so operators are not split into fake
terms (`site`, `example.com`) or treated as noise/word-lookup queries. `site:` queries
are no longer degraded by single-term rebuild heuristics. Actual enforcement of the
operator by the engine (restricting results to the site) is an engine-layer concern and
is **not** implemented here.

## Word-lookup intent

`isWordLookupQuery` recognizes a topic + definition cue (`apple 意思`, `决策树 是什么`,
`LLM 全称`, `async 是什么意思`) while excluding ordinary queries and compound words
(`意思表示 民法典`, `LLM 应用`). The existing result-level `isWordLookup` (dictionary
host / gloss title) is unchanged. No `runSearch` call-site uses `isWordLookupQuery`
yet — it is provided for ranking/degradation integration.

## Known limitations

- Weather city hints are a small curated list; an unlisted small city before a bare
  phenomenon (`某某 雷阵雨`) may not rewrite.
- Operator preservation fixes query understanding, not engine-side filtering; engines
  that ignore `site:`/`filetype:` still need engine-layer work.
- `杭州 空气质量` rewrites to `杭州天气` and returns weather forecasts rather than AQI
  pages; disambiguation to an AQI-specific query is out of scope.
- Year stripping changes the query sent to the engine; without a `runSearch` integration
  the observable result for year queries is unchanged from baseline.
