/**
 * Third-party model ratings for subagent selection.
 *
 * Data source: OpenRouter's public model catalog (https://openrouter.ai/api/v1/models),
 * which includes Artificial Analysis indices and Design Arena Elo scores per model.
 * The catalog is fetched in full and cached on disk; every model in it is rated,
 * regardless of which routes the user currently authorizes in DSH.
 */
import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'

export const CATALOG_URL = 'https://openrouter.ai/api/v1/models'
export const CACHE_VERSION = 1
/** Refresh automatically when the cache is older than this. */
export const CACHE_MAX_AGE_MS = 12 * 60 * 60 * 1000

export type TaskKind = 'cheap' | 'coding' | 'frontend' | 'agentic' | 'reasoning'

/** One model as received from OpenRouter (only the fields we consume). */
export interface RawOpenRouterModel {
  readonly id: string
  readonly name?: string
  readonly created?: number
  readonly context_length?: number
  readonly architecture?: { readonly output_modalities?: readonly string[] }
  readonly supported_parameters?: readonly string[]
  readonly pricing?: { readonly prompt?: string; readonly completion?: string }
  readonly benchmarks?: {
    readonly artificial_analysis?: Record<string, number | null> | null
    readonly design_arena?: readonly RawDesignArenaEntry[] | null
  } | null
}

export interface RawDesignArenaEntry {
  readonly arena?: string
  readonly category?: string
  readonly elo?: number | null
  readonly rank?: number | null
  readonly win_rate?: number | null
}

/** Normalized, flattened rating for one model. */
export interface ModelRating {
  /** Canonical OpenRouter model slug, e.g. "moonshotai/kimi-k3.1-pro". */
  readonly slug: string
  readonly name: string
  /** Unix seconds when OpenRouter listed the model. */
  readonly created?: number
  readonly contextLength?: number
  /** USD per million input tokens. */
  readonly inputPricePerMillion?: number
  /** USD per million output tokens. */
  readonly outputPricePerMillion?: number
  /** Whether the model advertises tool-calling support. */
  readonly supportsTools?: boolean
  /** Whether the model produces text output (subagent-capable candidates). */
  readonly textOutput?: boolean
  readonly aa?: {
    readonly intelligence?: number
    readonly engineering?: number
    readonly codingAgent?: number
  }
  /** Design Arena Elo by category, e.g. { website: 1396, uicomponent: 1332 }. */
  readonly design: Readonly<Record<string, number>>
  readonly rated: boolean
}

export interface RatingCatalog {
  readonly version: number
  /** ISO timestamp of the last successful download. */
  readonly fetchedAt: string
  readonly source: string
  readonly models: readonly ModelRating[]
  /** Explicit DSH model-id → OpenRouter slug overrides (e.g. provider-local aliases). */
  readonly aliases: Readonly<Record<string, string>>
}

/** A single benchmarked model with task-fit scores used for recommendations. */
export interface RankedModel {
  readonly slug: string
  readonly name: string
  readonly score: number
  readonly evidence: string
}

/** How a DSH route was matched to a catalog model. */
export type RatingMatchKind = 'exact' | 'normalized' | 'snapshot' | 'alias'

export interface RatingMatch {
  readonly rating: ModelRating
  readonly matchedBy: RatingMatchKind
  readonly note?: string
}

const DESIGN_TASK_CATEGORIES: Readonly<Record<string, readonly string[]>> = {
  frontend: ['website', 'uicomponent', 'fullstack'],
}

/** True for slug suffixes like ":batch", ":free", ":tee" that duplicate a canonical model. */
export function isVariantSlug(slug: string): boolean {
  return slug.startsWith('~') || /:(batch|free|tee|thinking)$/i.test(slug)
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function price(value: unknown): number | undefined {
  const parsed = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''))
  if (!Number.isFinite(parsed) || parsed < 0) return undefined
  // OpenRouter reports USD per token; convert to USD per million tokens.
  return Number((parsed * 1_000_000).toPrecision(4))
}

/** Flatten one OpenRouter model into a ModelRating. */
export function normalizeOpenRouterModel(raw: RawOpenRouterModel): ModelRating {
  const aa = raw.benchmarks?.artificial_analysis ?? undefined
  const intelligence = num(aa?.intelligence_index)
  const engineering = num(aa?.engineering_index)
  const codingAgent = num(aa?.coding_agent_index)
  const design: Record<string, number> = {}
  for (const entry of raw.benchmarks?.design_arena ?? []) {
    const category = entry?.category
    const elo = num(entry?.elo)
    if (typeof category !== 'string' || elo === undefined) continue
    // website/uicomponent appear under arena "models"; fullstack under "agents".
    if (design[category] === undefined || elo > design[category]) design[category] = elo
  }
  const hasAA = intelligence !== undefined || engineering !== undefined || codingAgent !== undefined
  const rated = hasAA || Object.keys(design).length > 0
  const input = price(raw.pricing?.prompt)
  const output = price(raw.pricing?.completion)
  const outputs = raw.architecture?.output_modalities
  return {
    slug: raw.id,
    name: typeof raw.name === 'string' ? raw.name : raw.id,
    ...(num(raw.created) === undefined ? {} : { created: num(raw.created) }),
    ...(num(raw.context_length) === undefined ? {} : { contextLength: num(raw.context_length) }),
    ...(input === undefined ? {} : { inputPricePerMillion: input }),
    ...(output === undefined ? {} : { outputPricePerMillion: output }),
    supportsTools: Array.isArray(raw.supported_parameters) ? raw.supported_parameters.includes('tools') : undefined,
    textOutput: outputs === undefined ? undefined : outputs.includes('text'),
    ...(hasAA ? { aa: { ...(intelligence === undefined ? {} : { intelligence }), ...(engineering === undefined ? {} : { engineering }), ...(codingAgent === undefined ? {} : { codingAgent }) } } : {}),
    design,
    rated,
  }
}

/** Build the complete catalog from the raw OpenRouter response. Every model is included. */
export function buildCatalog(response: unknown, fetchedAt = new Date().toISOString(), aliases: Readonly<Record<string, string>> = {}): RatingCatalog {
  const data = (response as { data?: unknown })?.data
  if (!Array.isArray(data)) throw new Error('OpenRouter model catalog response has no data array')
  const models: ModelRating[] = []
  for (const item of data) {
    if (!item || typeof item !== 'object' || typeof (item as RawOpenRouterModel).id !== 'string') continue
    models.push(normalizeOpenRouterModel(item as RawOpenRouterModel))
  }
  models.sort((a, b) => a.slug.localeCompare(b.slug))
  return { version: CACHE_VERSION, fetchedAt, source: CATALOG_URL, models, aliases }
}

function hasAnyRating(rating: ModelRating): boolean {
  return rating.rated
}

/** Score one rating for a task kind; undefined when it lacks the needed evidence or suitability. */
export function scoreForKind(model: ModelRating, kind: TaskKind): { readonly score: number; readonly evidence: string } | undefined {
  // The task kinds describe subagent work; image/audio-only or non-tool models are not valid subagents.
  if (!model.rated || isVariantSlug(model.slug) || model.textOutput === false || model.supportsTools === false) return undefined
  if (kind === 'frontend') {
    const parts = DESIGN_TASK_CATEGORIES.frontend.map(category => model.design[category]).filter((v): v is number => v !== undefined)
    if (parts.length === 0) return undefined
    const score = parts.reduce((sum, v) => sum + v, 0) / parts.length
    const evidence = DESIGN_TASK_CATEGORIES.frontend
      .filter(category => model.design[category] !== undefined)
      .map(category => `${category} ${model.design[category]}`).join(', ')
    return { score: Math.round(score), evidence }
  }
  if (kind === 'cheap') {
    const eng = model.aa?.engineering
    if (eng === undefined || eng < 30 || model.inputPricePerMillion === undefined || model.outputPricePerMillion === undefined) return undefined
    // Blend input/output as a rough cost proxy (assume 3 input tokens per output).
    const blended = model.inputPricePerMillion * 3 + model.outputPricePerMillion
    // Diminishing returns on extra price: reward engineering quality per log-dollar.
    const score = eng / Math.log10(10 + blended * 1000)
    return { score: Number(score.toFixed(2)), evidence: `engineering ${eng}, ~$${blended.toFixed(2)} per 1M blended (input×3 + output)` }
  }
  const aa = model.aa
  if (!aa) return undefined
  if (kind === 'coding') {
    if (aa.engineering === undefined) return undefined
    return { score: aa.engineering, evidence: `engineering ${aa.engineering}` }
  }
  if (kind === 'agentic') {
    if (aa.codingAgent === undefined) return undefined
    return { score: aa.codingAgent, evidence: `coding_agent ${aa.codingAgent}` }
  }
  if (aa.intelligence === undefined) return undefined
  return { score: aa.intelligence, evidence: `intelligence ${aa.intelligence}` }
}

/** Family key that collapses dated snapshots (e.g. …-1214 and …-1017) into one entry. */
function familyKey(slug: string): string {
  return slug.replace(/-\d{4}$/, '')
}

/** Return canonical, non-variant rated models sorted by fit for a task kind. Dated snapshots of the same family keep their best-scoring entry. */
export function rankModels(catalog: RatingCatalog, kind: TaskKind, limit = 5): RankedModel[] {
  const bestByFamily = new Map<string, RankedModel>()
  for (const model of catalog.models) {
    const result = scoreForKind(model, kind)
    if (result === undefined) continue
    const candidate: RankedModel = { slug: model.slug, name: model.name, ...result }
    const family = familyKey(model.slug)
    const existing = bestByFamily.get(family)
    if (existing === undefined || candidate.score > existing.score
      || (candidate.score === existing.score && (model.created ?? 0) > (catalog.models.find(m => m.slug === existing.slug)?.created ?? 0))) {
      bestByFamily.set(family, candidate)
    }
  }
  const scored = [...bestByFamily.values()]
  scored.sort((a, b) => b.score - a.score || a.slug.localeCompare(b.slug))
  return scored.slice(0, Math.max(1, Math.min(limit, 50)))
}

export interface AuthorizedRecommendation {
  readonly provider: string
  readonly model: string
  readonly score: number
  readonly evidence: string
  readonly ratingSlug: string
  readonly matchedBy: RatingMatchKind
  readonly note?: string
}

/**
 * Rank the user's authorized routes by fit for a task kind. Only routes with
 * matching benchmark evidence for that kind are returned; ties are ordered by
 * the route's order in the authorization list.
 */
export function recommendAuthorized(catalog: RatingCatalog, kind: TaskKind, authorized: readonly { readonly provider: string; readonly model: string }[]): AuthorizedRecommendation[] {
  const seen = new Set<string>()
  const out: AuthorizedRecommendation[] = []
  for (const route of authorized) {
    const key = `${route.provider}/${route.model}`
    if (seen.has(key)) continue
    seen.add(key)
    const match = matchRating(route.provider, route.model, catalog)
    if (!match) continue
    const scored = scoreForKind(match.rating, kind)
    if (!scored) continue
    out.push({ ...route, ...scored, ratingSlug: match.rating.slug, matchedBy: match.matchedBy, ...(match.note === undefined ? {} : { note: match.note }) })
  }
  return out.sort((a, b) => b.score - a.score)
}

/** Lowercase and drop separators, so "hy4flash" matches "hy4-flash". */
function compactId(id: string): string {
  return id.toLowerCase().replace(/[^a-z0-9.]+/g, '')
}

/** Strip a provider-local suffix that OpenRouter slugs never carry. */
function stripLocalSuffix(model: string): string {
  return model.trim().toLowerCase().replace(/-ioa$/i, '').replace(/-dev$/i, '')
}

function baseName(slug: string): string {
  const slash = slug.indexOf('/')
  return slash === -1 ? slug : slug.slice(slash + 1)
}

/** Pick the newest rated dated snapshot of a family, e.g. deepseek-v4.1-flash → …-1214. */
function newestRatedSnapshot(catalog: RatingCatalog, baseCompact: string): ModelRating | undefined {
  let best: ModelRating | undefined
  for (const model of catalog.models) {
    if (isVariantSlug(model.slug) || !model.rated) continue
    const compact = compactId(baseName(model.slug))
    // Dated snapshots append digits (e.g. -1214) or short qualifiers like -pro/-max.
    if (compact === baseCompact || !compact.startsWith(baseCompact)) continue
    const suffix = compact.slice(baseCompact.length)
    if (!/^\d+$/.test(suffix)) continue
    if (best === undefined || (model.created ?? 0) > (best.created ?? 0)) best = model
  }
  return best
}

/**
 * Resolve a DSH route (`provider`, `model`) to its catalog rating with the
 * resolution path recorded. Returns undefined when no unambiguous rating
 * exists; callers must report "unrated" instead of inventing a score.
 */
export function matchRating(provider: string, model: string, catalog: RatingCatalog): RatingMatch | undefined {
  const trimmed = model.trim()
  if (!trimmed) return undefined
  const bySlug = (slug: string) => catalog.models.find(item => item.slug === slug)

  const explicit = catalog.aliases[`${provider}/${trimmed}`] ?? catalog.aliases[trimmed]
  if (explicit) {
    const rating = bySlug(explicit)
    return rating === undefined ? undefined : { rating, matchedBy: 'alias', note: `alias → ${explicit}` }
  }
  const direct = bySlug(trimmed)
  if (direct?.rated) return { rating: direct, matchedBy: 'exact' }

  const stripped = stripLocalSuffix(trimmed)
  const wanted = compactId(stripped)
  if (!wanted) return undefined
  const canonical = catalog.models.filter(item => !isVariantSlug(item.slug))

  // Match either the full slug ("moonshotai/kimi-k3.1-pro") or its basename ("kimi-k3.1-pro").
  const normalized = canonical.filter(item => compactId(item.slug) === wanted || compactId(baseName(item.slug)) === wanted)
  if (normalized.length > 0) {
    const rated = normalized.find(item => item.rated)
    if (rated) return { rating: rated, matchedBy: 'normalized' }
    // The exact family name exists but only unrated base listings (e.g. "deepseek/deepseek-v4.1-flash").
    // Fall back to the newest rated dated snapshot so the route still gets evidence, with a note.
    const snapshot = newestRatedSnapshot(catalog, wanted)
    if (snapshot) {
      return { rating: snapshot, matchedBy: 'snapshot', note: `matched newest rated snapshot ${snapshot.slug}; ${normalized[0]!.slug} itself is unrated` }
    }
  }
  return undefined
}

/** Look up the rating of one DSH route; undefined when unmatched. */
export function ratingForRoute(provider: string, model: string, catalog: RatingCatalog): ModelRating | undefined {
  return matchRating(provider, model, catalog)?.rating
}

/** One-line human-readable score summary for a rating. */
export function summarizeRating(rating: ModelRating): string {
  const parts: string[] = []
  if (rating.aa?.intelligence !== undefined) parts.push(`intelligence ${rating.aa.intelligence}`)
  if (rating.aa?.engineering !== undefined) parts.push(`engineering ${rating.aa.engineering}`)
  if (rating.aa?.codingAgent !== undefined) parts.push(`coding_agent ${rating.aa.codingAgent}`)
  for (const category of ['website', 'uicomponent', 'fullstack']) {
    const elo = rating.design[category]
    if (elo !== undefined) parts.push(`${category} Elo ${elo}`)
  }
  const prices = [
    rating.inputPricePerMillion === undefined ? undefined : `$${rating.inputPricePerMillion.toFixed(2)}`,
    rating.outputPricePerMillion === undefined ? undefined : `$${rating.outputPricePerMillion.toFixed(2)}`,
  ].filter((v): v is string => v !== undefined)
  if (prices.length) parts.push(`price in/out ${prices.join('/')} per M`)
  if (rating.contextLength !== undefined) parts.push(`context ${Math.round(rating.contextLength / 1000)}k`)
  return parts.length ? parts.join(', ') : 'no benchmark data'
}

/** Compact, stable recommendation block injected into delegation guidance. */
export function recommendationSummary(catalog: RatingCatalog): string {
  const lines: string[] = []
  const sections: readonly [TaskKind, string][] = [
    ['cheap', 'Simple, well-scoped coding edits (engineering quality adjusted for price)'],
    ['coding', 'General coding and debugging (Artificial Analysis engineering index)'],
    ['frontend', 'Frontend / UI and design work (Design Arena Elo: website, uicomponent, fullstack)'],
    ['agentic', 'Long multi-step agentic tasks (Artificial Analysis coding_agent index)'],
  ]
  for (const [kind, title] of sections) {
    const top = rankModels(catalog, kind, 3)
    if (top.length === 0) continue
    lines.push(`- ${title}: ${top.map(item => `${item.slug} (${item.evidence})`).join('; ')}`)
  }
  return lines.join('\n')
}

export interface RatingsStoreOptions {
  readonly path?: string
  readonly fetchImpl?: typeof fetch
  readonly aliases?: Readonly<Record<string, string>>
  readonly now?: () => number
}

/**
 * Cached access to the full OpenRouter rating catalog. Reads from memory, then disk;
 * refreshes on demand or when the cache is older than CACHE_MAX_AGE_MS.
 */
export class RatingsStore {
  readonly path: string
  private readonly fetchImpl: typeof fetch
  private readonly aliases: Readonly<Record<string, string>>
  private readonly now: () => number
  private catalog: RatingCatalog | undefined
  private tail: Promise<unknown> = Promise.resolve()
  private lastError: string | undefined

  constructor(options: RatingsStoreOptions = {}) {
    this.path = options.path ?? dshHomePath('native-collab', 'model-ratings.json')
    const fetchImpl = options.fetchImpl ?? globalThis.fetch
    // Some runtimes expose fetch unbound; bind to globalThis to avoid "Illegal invocation".
    this.fetchImpl = fetchImpl ? fetchImpl.bind(globalThis) : fetchImpl
    this.aliases = options.aliases ?? {}
    this.now = options.now ?? Date.now
  }

  get error(): string | undefined { return this.lastError }

  /** Return the current catalog synchronously when loaded, otherwise undefined. */
  get snapshot(): RatingCatalog | undefined { return this.catalog }

  /** Ensure a fresh-enough catalog is available, reading disk first and fetching when stale/absent. */
  async get(signal?: AbortSignal): Promise<RatingCatalog> {
    if (this.catalog && !this.isStale(this.catalog)) return this.catalog
    return this.load(signal)
  }

  /** Load cached ratings from disk, refreshing when stale or absent. */
  async load(signal?: AbortSignal): Promise<RatingCatalog> {
    return this.enqueue(async () => {
      signal?.throwIfAborted()
      const existing = this.catalog
      if (existing && !this.isStale(existing)) return existing
      const disk = existing ?? await this.readDisk()
      if (disk && !this.isStale(disk)) { this.catalog = disk; return disk }
      try {
        return await this.fetchAndStore(signal)
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') throw error
        this.lastError = error instanceof Error ? error.message : String(error)
        if (disk) { this.catalog = disk; return disk }
        throw error
      }
    }) as Promise<RatingCatalog>
  }

  /** Force a network refresh; falls back to the previous catalog on failure. */
  async refresh(signal?: AbortSignal): Promise<RatingCatalog> {
    return this.enqueue(async () => {
      signal?.throwIfAborted()
      try {
        return await this.fetchAndStore(signal)
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') throw error
        this.lastError = error instanceof Error ? error.message : String(error)
        if (this.catalog) return this.catalog
        const disk = await this.readDisk()
        if (disk) { this.catalog = disk; return disk }
        throw error
      }
    }) as Promise<RatingCatalog>
  }

  /** Replace the in-memory catalog (tests and manual injection). */
  setCatalog(catalog: RatingCatalog): void { this.catalog = catalog }

  private isStale(catalog: RatingCatalog): boolean {
    const fetched = Date.parse(catalog.fetchedAt)
    if (!Number.isFinite(fetched)) return true
    return this.now() - fetched > CACHE_MAX_AGE_MS
  }

  private async fetchAndStore(signal?: AbortSignal): Promise<RatingCatalog> {
    const response = await this.fetchImpl(CATALOG_URL, { signal, headers: { accept: 'application/json' } })
    if (!response.ok) throw new Error(`OpenRouter model catalog request failed: HTTP ${response.status}`)
    const json = await response.json()
    const catalog = buildCatalog(json, new Date(this.now()).toISOString(), this.aliases)
    if (catalog.models.length === 0) throw new Error('OpenRouter model catalog response contained no models')
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
    await withFileLock(this.path, async () => {
      await writeFileAtomic(this.path, JSON.stringify({
        version: catalog.version, fetchedAt: catalog.fetchedAt, source: catalog.source, models: catalog.models, aliases: catalog.aliases,
      }) + '\n', { mode: 0o600 })
    }, signal === undefined ? {} : { signal })
    this.catalog = catalog
    this.lastError = undefined
    return catalog
  }

  private async readDisk(): Promise<RatingCatalog | undefined> {
    let text: string
    try { text = await readFile(this.path, 'utf8') } catch { return undefined }
    try {
      const value = JSON.parse(text) as Partial<RatingCatalog>
      if (value.version !== CACHE_VERSION || typeof value.fetchedAt !== 'string' || typeof value.source !== 'string' || !Array.isArray(value.models)) return undefined
      const models = value.models.filter(model => model && typeof model.slug === 'string' && typeof model.name === 'string' && typeof model.rated === 'boolean' && model.design && typeof model.design === 'object')
      return {
        version: CACHE_VERSION, fetchedAt: value.fetchedAt, source: value.source,
        models: models.map(model => ({ ...model, design: { ...model.design } })),
        aliases: { ...this.aliases, ...(value.aliases && typeof value.aliases === 'object' ? value.aliases : {}) },
      }
    } catch { return undefined }
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation)
    this.tail = result.then(() => {}, () => {})
    return result
  }
}
