import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fixture, text } from './native-fixture.mjs'
import {
  buildCatalog, matchRating, rankModels, recommendAuthorized, recommendationSummary,
  RatingsStore, summarizeRating, CACHE_MAX_AGE_MS,
} from '../dist/native/model-ratings.js'
import { ratingsStatus, ratingsGuidance, renderRatingsReport } from '../dist/native/model-ratings-tool.js'

const raw = {
  data: [
    {
      id: 'anthropic/claude-fable-5.2', name: 'Anthropic: Claude Fable 5.2', created: 1794253700,
      context_length: 1000000, architecture: { output_modalities: ['text'] }, supported_parameters: ['tools'],
      pricing: { prompt: '0.000008', completion: '0.00004' },
      benchmarks: {
        artificial_analysis: { intelligence_index: 65, engineering_index: 73, coding_agent_index: 58, coding_index: null },
        design_arena: [
          { arena: 'models', category: 'website', elo: 1412, rank: 3 },
          { arena: 'models', category: 'uicomponent', elo: 1387, rank: 1 },
          { arena: 'agents', category: 'fullstack', elo: 1467, rank: 1 },
        ],
      },
    },
    {
      id: 'openai/gpt-6.3-astra', name: 'OpenAI: GPT-6.3 Astra', created: 1796996550,
      context_length: 1050000, architecture: { output_modalities: ['text'] }, supported_parameters: ['tools'],
      pricing: { prompt: '0.000008', completion: '0.00004' },
      benchmarks: {
        artificial_analysis: { intelligence_index: 64, engineering_index: 68, coding_agent_index: 55, coding_index: null },
        design_arena: [{ arena: 'models', category: 'website', elo: 1434, rank: 1 }],
      },
    },
    {
      id: 'moonshotai/kimi-k3.1-pro', name: 'MoonshotAI: Kimi K3.1 Pro', created: 1792778188,
      context_length: 1048576, architecture: { output_modalities: ['text'] }, supported_parameters: ['tools'],
      pricing: { prompt: '0.000000207', completion: '0.0000081' },
      benchmarks: {
        artificial_analysis: { intelligence_index: 47, engineering_index: 51, coding_agent_index: 49, coding_index: null },
        design_arena: [
          { arena: 'models', category: 'website', elo: 1376, rank: 11 },
          { arena: 'models', category: 'uicomponent', elo: 1345, rank: 7 },
          { arena: 'agents', category: 'fullstack', elo: 1394, rank: 4 },
        ],
      },
    },
    {
      id: 'deepseek/deepseek-v4.1-flash', name: 'DeepSeek: DeepSeek V4.1 Flash', created: 1790000000,
      context_length: 1048576, architecture: { output_modalities: ['text'] }, supported_parameters: ['tools'],
      pricing: { prompt: '0.00000005', completion: '0.00000048' },
      benchmarks: { artificial_analysis: { intelligence_index: null, engineering_index: null, coding_agent_index: null, coding_index: null }, design_arena: [] },
    },
    {
      id: 'deepseek/deepseek-v4.1-flash-1017', name: 'DeepSeek: DeepSeek V4.1 Flash 1017', created: 1791900000,
      context_length: 1048576, architecture: { output_modalities: ['text'] }, supported_parameters: ['tools'],
      pricing: { prompt: '0.00000004', completion: '0.00000025' },
      benchmarks: { artificial_analysis: { intelligence_index: 32, engineering_index: 37, coding_agent_index: 37 }, design_arena: [{ arena: 'models', category: 'website', elo: 1339, rank: 23 }] },
    },
    {
      id: 'deepseek/deepseek-v4.1-flash-1214', name: 'DeepSeek: DeepSeek V4.1 Flash 1214', created: 1797250980,
      context_length: 1048576, architecture: { output_modalities: ['text'] }, supported_parameters: ['tools'],
      pricing: { prompt: '0.000000034', completion: '0.00000046' },
      benchmarks: { artificial_analysis: { intelligence_index: 41, engineering_index: 45, coding_agent_index: 49 }, design_arena: [{ arena: 'models', category: 'website', elo: 1369, rank: 12 }] },
    },
    {
      id: 'deepseek/deepseek-v4.1-flash-1214:batch', name: 'DeepSeek: DeepSeek V4.1 Flash 1214 (batch)', created: 1797250980,
      architecture: { output_modalities: ['text'] }, supported_parameters: ['tools'],
      benchmarks: { artificial_analysis: { engineering_index: 45, coding_agent_index: 49 }, design_arena: [{ arena: 'models', category: 'website', elo: 1369, rank: 12 }] },
    },
    {
      id: 'tencent/hy4-flash', name: 'Tencent: Hy4 flash', created: 1795900000,
      context_length: 1048576, architecture: { output_modalities: ['text'] }, supported_parameters: ['tools'],
      pricing: { prompt: '0.00000007', completion: '0.00000028' },
      benchmarks: { artificial_analysis: { intelligence_index: 24, engineering_index: 30, coding_agent_index: null }, design_arena: [{ arena: 'models', category: 'website', elo: 1273, rank: 65 }] },
    },
    {
      id: 'minimax/minimax-m4', name: 'MiniMax: MiniMax M4', created: 1796311489,
      context_length: 1000000, architecture: { output_modalities: ['text'] }, supported_parameters: ['tools'],
      pricing: { prompt: '0.0000008', completion: '0.0000031' },
      benchmarks: { artificial_analysis: { intelligence_index: 47, engineering_index: 51, coding_index: null, coding_agent_index: null }, design_arena: [] },
    },
    {
      id: 'example/unrated-model', name: 'Example: Unrated Model', architecture: { output_modalities: ['text'] }, supported_parameters: ['tools'],
      pricing: { prompt: '0', completion: '0' }, benchmarks: null,
    },
    {
      id: 'example/image-only', name: 'Example: Image Only', architecture: { output_modalities: ['image'] },
      supported_parameters: [], benchmarks: { artificial_analysis: { intelligence_index: 99, engineering_index: 99 }, design_arena: [{ arena: 'models', category: 'website', elo: 1999 }] },
    },
  ],
}

test('catalog covers every listed model with normalized ratings, prices, and variant handling', () => {
  const catalog = buildCatalog(raw, '2026-12-17T00:00:00.000Z')
  assert.equal(catalog.models.length, raw.data.length)
  assert.equal(catalog.models.filter(model => model.rated).length, 9)
  const flash = catalog.models.find(model => model.slug === 'deepseek/deepseek-v4.1-flash-1214')
  assert.equal(flash.aa.engineering, 45)
  assert.equal(flash.aa.codingAgent, 49)
  assert.equal(flash.aa.intelligence, 41)
  assert.equal(flash.design.website, 1369)
  assert.equal(flash.inputPricePerMillion, 0.034)
  assert.equal(flash.outputPricePerMillion, 0.46)
  assert.equal(flash.supportsTools, true)
  const unrated = catalog.models.find(model => model.slug === 'example/unrated-model')
  assert.equal(unrated.rated, false)
  assert.equal(unrated.inputPricePerMillion, 0)
  assert.throws(() => buildCatalog({}), /no data array/)
})

test('task rankings exclude variants, non-tool models, and unrated models', () => {
  const catalog = buildCatalog(raw)
  const frontend = rankModels(catalog, 'frontend', 10)
  assert.deepEqual(frontend.map(model => model.slug), ['openai/gpt-6.3-astra', 'anthropic/claude-fable-5.2', 'moonshotai/kimi-k3.1-pro', 'deepseek/deepseek-v4.1-flash-1214', 'tencent/hy4-flash'])
  assert.ok(frontend.every(model => !model.slug.includes(':') && !model.slug.startsWith('~')))
  assert.equal(frontend.some(model => model.slug === 'example/image-only'), false)
  assert.equal(frontend.some(model => model.slug === 'example/unrated-model'), false)
  assert.equal(frontend[1].evidence.includes('website 1412'), true)
  const coding = rankModels(catalog, 'coding', 3)
  assert.deepEqual(coding.map(model => model.slug), ['anthropic/claude-fable-5.2', 'openai/gpt-6.3-astra', 'minimax/minimax-m4'])
  const agentic = rankModels(catalog, 'agentic', 10)
  assert.equal(agentic[0].slug, 'anthropic/claude-fable-5.2')
  assert.equal(agentic.some(model => model.slug === 'minimax/minimax-m4'), false)
  const reasoning = rankModels(catalog, 'reasoning', 2)
  assert.deepEqual(reasoning.map(model => model.slug), ['anthropic/claude-fable-5.2', 'openai/gpt-6.3-astra'])
  const cheap = rankModels(catalog, 'cheap', 10)
  assert.equal(cheap.some(model => model.slug === 'example/unrated-model'), false)
  assert.equal(cheap.some(model => model.slug === 'anthropic/claude-fable-5.2'), true)
  // Dated snapshots are independent entries; the newest V4.1 Flash appears, not the older -1017 snapshot only.
  assert.equal(cheap.some(model => model.slug === 'deepseek/deepseek-v4.1-flash-1214'), true)
  assert.ok(rankModels(catalog, 'frontend', 0).length === 1, 'limit floor is 1')
})

test('route matching is explicit about exact, normalized, snapshot, and unrated outcomes', () => {
  const catalog = buildCatalog(raw)
  const exact = matchRating('openrouter', 'moonshotai/kimi-k3.1-pro', catalog)
  assert.equal(exact.matchedBy, 'exact')
  assert.equal(exact.rating.slug, 'moonshotai/kimi-k3.1-pro')
  const normalized = matchRating('tencent-intranet', 'kimi-k3.1-pro', catalog)
  assert.equal(normalized.matchedBy, 'normalized')
  assert.equal(normalized.rating.slug, 'moonshotai/kimi-k3.1-pro')
  const compact = matchRating('tencent-intranet', 'hy4flash', catalog)
  assert.equal(compact.matchedBy, 'normalized')
  assert.equal(compact.rating.slug, 'tencent/hy4-flash')
  const snapshot = matchRating('tencent-intranet', 'deepseek-v4.1-flash-ioa', catalog)
  assert.equal(snapshot.matchedBy, 'snapshot')
  assert.equal(snapshot.rating.slug, 'deepseek/deepseek-v4.1-flash-1214')
  assert.match(snapshot.note, /newest rated snapshot/)
  assert.equal(matchRating('tencent-intranet', 'mystery-model', catalog), undefined)
  assert.equal(matchRating('tencent-intranet', '', catalog), undefined)
  assert.equal(matchRating('tencent-intranet', 'deepseek-v4.1-flash-ioa', buildCatalog(raw, undefined, { 'tencent-intranet/deepseek-v4.1-flash-ioa': 'deepseek/deepseek-v4.1-flash-1214' })).matchedBy, 'alias')
  assert.match(summarizeRating(exact.rating), /engineering 51/)
  assert.match(summarizeRating(exact.rating), /website Elo 1376/)
  assert.match(summarizeRating(exact.rating), /price in\/out \$0\.21\/\$8\.10 per M/)
})

test('authorized picks only return evidenced, tool-capable routes and sort by fit', () => {
  const catalog = buildCatalog(raw)
  const authorized = [
    { provider: 'tencent-intranet', model: 'deepseek-v4.1-flash-ioa' },
    { provider: 'tencent-intranet', model: 'minimax-m4' },
    { provider: 'tencent-intranet', model: 'kimi-k3.1-pro' },
    { provider: 'tencent-intranet', model: 'hy4flash' },
    { provider: 'tencent-intranet', model: 'mystery-model' },
  ]
  assert.deepEqual(recommendAuthorized(catalog, 'frontend', authorized).map(item => item.model), ['kimi-k3.1-pro', 'deepseek-v4.1-flash-ioa', 'hy4flash'])
  assert.deepEqual(recommendAuthorized(catalog, 'agentic', authorized).map(item => item.model), ['deepseek-v4.1-flash-ioa', 'kimi-k3.1-pro'])
  assert.deepEqual(recommendAuthorized(catalog, 'coding', authorized).slice(0, 2).map(item => item.model), ['minimax-m4', 'kimi-k3.1-pro'])
  assert.equal(recommendAuthorized(catalog, 'agentic', [{ provider: 'mock', model: 'a' }]).length, 0)
  assert.match(recommendationSummary(catalog), /Simple, well-scoped coding edits/)
})

test('ratings store fetches once, caches on disk, refreshes when stale, and falls back on failure', async () => {
  const home = await mkdtemp(join(tmpdir(), 'ratings-store-'))
  const path = join(home, 'model-ratings.json')
  let calls = 0, now = Date.parse('2026-12-17T00:00:00.000Z'), fail = false
  const fetchImpl = async url => {
    calls++
    assert.match(String(url), /openrouter\.ai\/api\/v1\/models/)
    if (fail) return new Response('nope', { status: 503 })
    return new Response(JSON.stringify(raw), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const store = new RatingsStore({ path, fetchImpl, now: () => now })
  assert.equal(store.snapshot, undefined)
  const first = await store.get()
  assert.equal(calls, 1)
  assert.equal(first.models.length, raw.data.length)
  assert.equal(store.error, undefined)
  assert.ok(JSON.parse(await readFile(path, 'utf8')).models.length === raw.data.length)
  // A fresh catalog is served from memory without touching the network.
  await store.get(); await store.get()
  assert.equal(calls, 1)
  // A new store instance reads the cached file without downloading.
  const warm = new RatingsStore({ path, fetchImpl, now: () => now })
  const second = await warm.get()
  assert.equal(calls, 1)
  assert.equal(second.fetchedAt, first.fetchedAt)
  // Stale caches refresh; a failed refresh keeps serving the previous catalog and records the error.
  now += CACHE_MAX_AGE_MS + 1
  const stale = new RatingsStore({ path, fetchImpl, now: () => now })
  await stale.get()
  assert.equal(calls, 2)
  fail = true
  const fallback = await stale.refresh()
  assert.equal(calls, 3)
  assert.equal(fallback.models.length, raw.data.length)
  assert.match(stale.error, /HTTP 503/)
  fail = false
  await stale.refresh()
  assert.equal(calls, 4)
  assert.equal(stale.error, undefined)
  // Without any cache, a network failure surfaces as an error.
  const cold = new RatingsStore({ path: join(home, 'none.json'), fetchImpl: async () => new Response('x', { status: 500 }), now: () => now })
  await assert.rejects(cold.get(), /HTTP 500/)
  assert.match(cold.error, /HTTP 500/)
  // Corrupt cache files are ignored and replaced by a fresh download.
  await writeFile(path, '{broken json')
  fail = false
  const repaired = new RatingsStore({ path, fetchImpl, now: () => now })
  await repaired.get()
  assert.equal(calls, 5)
})

test('registering a catalog updates the get_model_ratings tool and the dynamic prompt section', async t => {
  const f = await fixture({}, { startup: true })
  t.after(() => f.dispose())
  const tool = f.ctx.tools.get('get_model_ratings')
  assert.ok(tool, 'rating lookup tool is registered')
  const policy = f.ctx.get('collabEnhancements')
  // Run the no-catalog paths against the pure renderer and guidance helpers to stay hermetic.
  assert.equal(policy.ratings.snapshot, undefined)
  assert.match(renderRatingsReport(undefined, { task: 'frontend' }, []), /not loaded yet/)
  assert.equal(ratingsGuidance(undefined, []), '')
  const before = await f.ctx.systemPrompt.assemble({ agent: f.parent, scope: f.parent })
  assert.equal(before.sections.find(section => section.name === 'native-collab:model-ratings')?.text, '')
  // Use a fresh timestamp so the injected catalog never triggers a live network refresh.
  const catalog = buildCatalog(raw, new Date().toISOString())
  // Replace store network fetches with an immediate injected catalog snapshot.
  policy.ratings.setCatalog(catalog)
  // Give the default mock user a realistic authorized policy.
  await f.setRoutes({ allowedModels: [
    { provider: 'tencent-intranet', model: 'deepseek-v4.1-flash-ioa' },
    { provider: 'tencent-intranet', model: 'minimax-m4' },
    { provider: 'tencent-intranet', model: 'kimi-k3.1-pro' },
    { provider: 'tencent-intranet', model: 'hy4flash' },
  ] })
  const after = await f.ctx.systemPrompt.assemble({ agent: f.parent, scope: f.parent })
  const guidance = after.sections.find(section => section.name === 'native-collab:model-ratings')
  assert.ok(guidance)
  assert.equal(after.sections.filter(section => section.name === 'native-collab:model-ratings').length, 1)
  assert.match(guidance.text, /Third-party model ratings/)
  assert.match(guidance.text, /Best authorized route per task kind/)
  assert.match(guidance.text, /frontend: tencent-intranet\/kimi-k3\.1-pro/)
  assert.match(guidance.text, /get_model_ratings\(task=/)
  const front = text(await f.call('get_model_ratings', { task: 'frontend', limit: 3 }))
  assert.match(front, /Ranked by "frontend" fit across the full catalog/)
  assert.match(front, /openai\/gpt-6\.3-astra/)
  assert.match(front, /tencent-intranet\/kimi-k3\.1-pro → moonshotai\/kimi-k3\.1-pro: website 1376/)
  assert.match(front, /\[matched newest rated snapshot/)
  const coding = text(await f.call('get_model_ratings', { task: 'coding', limit: 2 }))
  assert.match(coding, /tencent-intranet\/minimax-m4 → minimax\/minimax-m4: engineering 51/)
  const query = text(await f.call('get_model_ratings', { query: 'kimi' }))
  assert.match(query, /moonshotai\/kimi-k3\.1-pro/)
  assert.match(query, /\[authorized as tencent-intranet\/kimi-k3\.1-pro\]/)
  assert.match(text(await f.call('get_model_ratings', { task: 'unknown-kind' })), /Unknown task kind/)
  assert.match(text(await f.call('get_model_ratings', {})), /Authorized child routes and their ratings/)
  const owner = f.ctx.extend({ invocation: { peer: { principal: { kind: 'owner' } } } }).get('collabEnhancements')
  assert.throws(() => policy.readModelRatings(), /available only to the user/)
  await assert.rejects(policy.refreshModelRatings(), /available only to the user/)
  const status = owner.readModelRatings()
  assert.equal(status.loaded, true)
  assert.equal(status.ratedCount, 9)
  assert.equal(status.totalCount, raw.data.length)
  assert.deepEqual(status.bestAuthorized.map(item => `${item.task}:${item.model}`), [
    'cheap:deepseek-v4.1-flash-ioa', 'coding:minimax-m4', 'frontend:kimi-k3.1-pro', 'agentic:deepseek-v4.1-flash-ioa', 'reasoning:minimax-m4',
  ])
  // Disposing the plugin removes both the tool and the guidance.
  await f.entry.fiber.dispose()
  assert.equal(f.ctx.tools.get('get_model_ratings'), undefined)
})
