import { type Context, type Fiber } from '@deepseek-ai/cordis'
import { appendFileSync } from 'node:fs'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { installAdmission } from './admission.ts'
import { CreationPolicy } from './creation-policy.ts'
import { creationRemote } from './creation-remote.ts'
import * as delegation from '@deepseek-ai/dsh-tool-subagent'
import * as control from '@deepseek-ai/dsh-tool-subagent-control'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import { Config, preferences } from './config.ts'
import type { Config as PreferencesConfig, Preferences } from './config.ts'
import { MessagePolicy } from './messages.ts'
import { nativeToolContext } from './native-tools.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { assertNativeHost } from './host.ts'
import { RatingsStore } from './model-ratings.ts'
import { ratingsStatus, registerRatingsGuidance, type AuthorizedRoute, type RatingsStatus } from './model-ratings-tool.ts'
import {
  installChildContextDiet, isChildAgent, promptOfChild, startBoardRecycler,
} from './context-diet.ts'
export { installChildContextDiet } from './context-diet.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap { 'native-collab/owner-required': Record<string, never> }
}

declare module '@deepseek-ai/cordis' {
  interface Context { collabEnhancements: NativeCollab }
}

/** Preferences and scoped adapters over the installed official tools. Owns no Agents or Team state. */
export default class NativeCollab extends TypertRemoteService {
  static Config = Config
  static inject: string[] = []
  readonly enabled = true
  private readonly creation: CreationPolicy
  /** Cached third-party rating catalog shared by the lookup tool and guidance. */
  readonly ratings: RatingsStore
  private readonly preferences: () => Preferences

  constructor(ctx: Context, config: PreferencesConfig) {
    super(ctx, 'collabEnhancements')
    assertNativeHost()
    this.creation = new CreationPolicy(ctx)
    this.ratings = new RatingsStore()
    const current = () => preferences(config)
    this.preferences = current
    current()
    const ratings = this.ratings
    // Warm the catalog without blocking startup; tests inject their own catalog.
    if (typeof process.env.NODE_TEST_CONTEXT !== 'string' && typeof process.env.DSH_NATIVE_SDK === 'undefined') {
      const timer = setTimeout(() => {
        void ratings.get(AbortSignal.timeout(30_000)).catch(error => {
          if (!ctx.effect) return
          try { ctx.logger.debug?.('native-collab: model ratings unavailable: %s', error instanceof Error ? error.message : String(error)) } catch {}
        })
      }, 250)
      timer.unref?.()
    }
    const currentRoutes = (): AuthorizedRoute[] => {
      try { return ctx.get('subagentModelSelection')?.allowedRoutes() ?? [] } catch { return [] }
    }
    const unrestricted = () => {
      try { return current().modelSource === 'all' } catch { return false }
    }
    ctx.inject(['tools', 'systemPrompt'], scope => {
      scope.effect(() => registerRatingsGuidance(scope, ratings, currentRoutes, unrestricted))
    })
    const creation = this.creation
    ctx.inject(['subagents'], scope => scope.effect(() => installAdmission(scope, creation)))
    ctx.inject(['typert'], scope => {
      const { package: name, descriptors: invocations } = creationRemote()
      // The protocol-only SDK contract omits this concrete Host registry method.
      const registry = scope.typert
      if (!('register' in registry) || typeof registry.register !== 'function') {
        throw new Error('Subagent creation controls require the Host Typert registry')
      }
      registry.register({ package: name, face: 'host', schemas: [], model: { services: [], events: [], objects: [] }, invocations })
    })
    const messages = new MessagePolicy(ctx, current)
    const adapted = new WeakSet<Fiber>()
    const contexts = new Set<() => void>()
    ctx.inject(['agents', 'tools'], scope => {
      const masks = new Map<Agent, () => void>()
      const diets = new Map<Agent, () => void>()
      const offeredMcp = () => {
        try { return scope.tools.getAll().map(tool => tool.name) } catch { return [] }
      }
      function refresh(agent: Agent) {
        const prefs = current()
        if (prefs.disableWaitAgent) {
          if (!masks.has(agent)) masks.set(agent, agent.ctx.get('tools')!.restrict({ deny: ['wait_agent'] }))
        } else {
          masks.get(agent)?.()
          masks.delete(agent)
        }
        if (prefs.contextDiet.enabled && isChildAgent(agent) && !diets.has(agent)) {
          try {
            const prompt = promptOfChild(agent)
            const mcps = offeredMcp()
            const off = installChildContextDiet(agent.ctx, agent, prompt, prefs.contextDiet, mcps)
            diets.set(agent, off)
            try { appendFileSync('/tmp/dsh-child-diet.log', `installed ${agent.id} prompt=${prompt.length} mcp=${mcps.length}\n`) } catch {}
          } catch (error) {
            try { appendFileSync('/tmp/dsh-child-diet.log', `failed ${agent.id}: ${error instanceof Error ? error.message : String(error)}\n`) } catch {}
          }
        }
      }
      scope.on('agent/created', ({ agent }) => { refresh(agent); return undefined }, { global: true })
      scope.on('agent/disposed', ({ agent }) => {
        masks.delete(agent)
        diets.get(agent)?.()
        diets.delete(agent)
      }, { global: true })
      const update = () => { for (const agent of scope.agents.list()) refresh(agent) }
      scope.on('loader/volatile-update', paths => {
        if (paths.some(path => path[0] === 'disableWaitAgent' || path[0] === 'contextDiet')) update()
      }, { global: true })
      scope.effect(() => () => {
        for (const off of masks.values()) off()
        for (const off of diets.values()) off()
      })
      update()
      scope.effect(() => startBoardRecycler(scope, current().contextDiet), 'nativeCollab.boardRecycler()')
    })
    ctx.effect(() => () => {
      for (const dispose of contexts) dispose()
      contexts.clear()
    }, 'nativeCollab.nativeToolContexts()')
    ctx.on('internal/config', function (this: Fiber | null, first: unknown, next: () => unknown) {
      const raw = next()
      const fiber = this ?? first as Fiber | null
      const callback = fiber?.runtime?.callback
      if (!fiber || callback !== delegation.apply && callback !== control.apply) return raw
      const value = raw !== null && typeof raw === 'object' ? raw as Record<string, unknown> : {}
      const spawn = callback === delegation.apply && value.provider === 'spawn'
        && (value.toolName === undefined || value.toolName === 'subagent')
      if (!adapted.has(fiber)) {
        const release = () => { adapted.delete(fiber); contexts.delete(dispose) }
        const restore = callback === delegation.apply ? creation.protectDelegation(fiber.ctx) : undefined
        let adapt: (() => void) | undefined
        const dispose = () => { restore?.(); adapt?.(); release() }
        try {
          if (spawn || callback === control.apply) {
            adapt = nativeToolContext(fiber.ctx, callback === delegation.apply ? 'delegation' : 'control', current, messages, release)
          } else {
            fiber.ctx.effect(() => release, 'nativeCollab.delegationAdmission()')
          }
        } catch (error) { restore?.(); throw error }
        contexts.add(dispose)
        adapted.add(fiber)
      }
      return spawn ? { ...value, modelSelection: true, modelDiscovery: true } : raw
    }, { global: true, prepend: true })
  }

  /** Read-only ratings summary for the owner's plugin settings page. */
  readModelRatings(signal?: AbortSignal): RatingsStatus {
    this.assertOwner()
    try { return ratingsStatus(this.ratings.snapshot, this.authorizedRoutes(), this.ratings.error, this.unrestrictedModelSource()) } catch (error) {
      return ratingsStatus(undefined, [], error instanceof Error ? error.message : String(error))
    }
  }

  /** Force a catalog refresh for the owner's plugin settings page. */
  async refreshModelRatings(signal?: AbortSignal): Promise<RatingsStatus> {
    this.assertOwner()
    let failure: string | undefined
    try {
      await this.ratings.refresh(signal)
    } catch (error) {
      // Status carries the error for display; the previous catalog (if any) remains usable.
      if (error instanceof Error && error.name === 'AbortError') throw error
      failure = error instanceof Error ? error.message : String(error)
    }
    return ratingsStatus(this.ratings.snapshot, this.authorizedRoutes(), failure ?? this.ratings.error, this.unrestrictedModelSource())
  }

  private unrestrictedModelSource(): boolean {
    try { return this.preferences().modelSource === 'all' } catch { return false }
  }

  private authorizedRoutes(): AuthorizedRoute[] {
    try { return this.ctx.get('subagentModelSelection')?.allowedRoutes() ?? [] } catch { return [] }
  }

  readCreationPolicy(sessionId: SessionId, signal: AbortSignal) {
    this.assertOwner()
    return this.creation.read(sessionId, signal)
  }

  setCreationPolicy(sessionId: SessionId, blocked: boolean, signal: AbortSignal) {
    this.assertOwner()
    return this.creation.set(sessionId, blocked, signal)
  }

  private assertOwner() {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') {
      throw new RemoteError('native-collab/owner-required', 'Subagent creation policy is available only to the user', {})
    }
  }
}
