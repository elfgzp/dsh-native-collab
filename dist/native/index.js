import {} from '@deepseek-ai/cordis';
import { appendFileSync } from 'node:fs';
import { RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { installAdmission } from './admission.js';
import { CreationPolicy } from './creation-policy.js';
import { creationRemote } from './creation-remote.js';
import * as delegation from '@deepseek-ai/dsh-tool-subagent';
import * as control from '@deepseek-ai/dsh-tool-subagent-control';
import { Config, preferences } from './config.js';
import { MessagePolicy } from './messages.js';
import { nativeToolContext } from './native-tools.js';
import { assertNativeHost } from './host.js';
import { RatingsStore } from './model-ratings.js';
import { ratingsStatus, registerRatingsGuidance } from './model-ratings-tool.js';
import { installChildContextDiet, isChildAgent, promptOfChild, startBoardRecycler, } from './context-diet.js';
export { installChildContextDiet } from './context-diet.js';
/** Preferences and scoped adapters over the installed official tools. Owns no Agents or Team state. */
export default class NativeCollab extends TypertRemoteService {
    static Config = Config;
    static inject = [];
    enabled = true;
    creation;
    /** Cached third-party rating catalog shared by the lookup tool and guidance. */
    ratings;
    preferences;
    constructor(ctx, config) {
        super(ctx, 'collabEnhancements');
        assertNativeHost();
        this.creation = new CreationPolicy(ctx);
        this.ratings = new RatingsStore();
        const current = () => preferences(config);
        this.preferences = current;
        current();
        const ratings = this.ratings;
        // Warm the catalog without blocking startup; tests inject their own catalog.
        if (typeof process.env.NODE_TEST_CONTEXT !== 'string' && typeof process.env.DSH_NATIVE_SDK === 'undefined') {
            const timer = setTimeout(() => {
                void ratings.get(AbortSignal.timeout(30_000)).catch(error => {
                    if (!ctx.effect)
                        return;
                    try {
                        ctx.logger.debug?.('native-collab: model ratings unavailable: %s', error instanceof Error ? error.message : String(error));
                    }
                    catch { }
                });
            }, 250);
            timer.unref?.();
        }
        const currentRoutes = () => {
            try {
                return ctx.get('subagentModelSelection')?.allowedRoutes() ?? [];
            }
            catch {
                return [];
            }
        };
        const unrestricted = () => {
            try {
                return current().modelSource === 'all';
            }
            catch {
                return false;
            }
        };
        ctx.inject(['tools', 'systemPrompt'], scope => {
            scope.effect(() => registerRatingsGuidance(scope, ratings, currentRoutes, unrestricted));
        });
        const creation = this.creation;
        ctx.inject(['subagents'], scope => scope.effect(() => installAdmission(scope, creation)));
        ctx.inject(['typert'], scope => {
            const { package: name, descriptors: invocations } = creationRemote();
            // The protocol-only SDK contract omits this concrete Host registry method.
            const registry = scope.typert;
            if (!('register' in registry) || typeof registry.register !== 'function') {
                throw new Error('Subagent creation controls require the Host Typert registry');
            }
            registry.register({ package: name, face: 'host', schemas: [], model: { services: [], events: [], objects: [] }, invocations });
        });
        const messages = new MessagePolicy(ctx, current);
        const adapted = new WeakSet();
        const contexts = new Set();
        ctx.inject(['agents', 'tools'], scope => {
            const masks = new Map();
            const diets = new Map();
            const offeredMcp = () => {
                try {
                    return scope.tools.getAll().map(tool => tool.name);
                }
                catch {
                    return [];
                }
            };
            function refresh(agent) {
                const prefs = current();
                if (prefs.disableWaitAgent) {
                    if (!masks.has(agent))
                        masks.set(agent, agent.ctx.get('tools').restrict({ deny: ['wait_agent'] }));
                }
                else {
                    masks.get(agent)?.();
                    masks.delete(agent);
                }
                if (prefs.contextDiet.enabled && isChildAgent(agent) && !diets.has(agent)) {
                    try {
                        const prompt = promptOfChild(agent);
                        const mcps = offeredMcp();
                        const off = installChildContextDiet(agent.ctx, agent, prompt, prefs.contextDiet, mcps);
                        diets.set(agent, off);
                        try {
                            appendFileSync('/tmp/dsh-child-diet.log', `installed ${agent.id} prompt=${prompt.length} mcp=${mcps.length}\n`);
                        }
                        catch { }
                    }
                    catch (error) {
                        try {
                            appendFileSync('/tmp/dsh-child-diet.log', `failed ${agent.id}: ${error instanceof Error ? error.message : String(error)}\n`);
                        }
                        catch { }
                    }
                }
            }
            scope.on('agent/created', ({ agent }) => { refresh(agent); return undefined; }, { global: true });
            scope.on('agent/disposed', ({ agent }) => {
                masks.delete(agent);
                diets.get(agent)?.();
                diets.delete(agent);
            }, { global: true });
            const update = () => { for (const agent of scope.agents.list())
                refresh(agent); };
            scope.on('loader/volatile-update', paths => {
                if (paths.some(path => path[0] === 'disableWaitAgent' || path[0] === 'contextDiet'))
                    update();
            }, { global: true });
            scope.effect(() => () => {
                for (const off of masks.values())
                    off();
                for (const off of diets.values())
                    off();
            });
            update();
            scope.effect(() => startBoardRecycler(scope, current().contextDiet), 'nativeCollab.boardRecycler()');
        });
        ctx.effect(() => () => {
            for (const dispose of contexts)
                dispose();
            contexts.clear();
        }, 'nativeCollab.nativeToolContexts()');
        ctx.on('internal/config', function (first, next) {
            const raw = next();
            const fiber = this ?? first;
            const callback = fiber?.runtime?.callback;
            if (!fiber || callback !== delegation.apply && callback !== control.apply)
                return raw;
            const value = raw !== null && typeof raw === 'object' ? raw : {};
            const spawn = callback === delegation.apply && value.provider === 'spawn'
                && (value.toolName === undefined || value.toolName === 'subagent');
            if (!adapted.has(fiber)) {
                const release = () => { adapted.delete(fiber); contexts.delete(dispose); };
                const restore = callback === delegation.apply ? creation.protectDelegation(fiber.ctx) : undefined;
                let adapt;
                const dispose = () => { restore?.(); adapt?.(); release(); };
                try {
                    if (spawn || callback === control.apply) {
                        adapt = nativeToolContext(fiber.ctx, callback === delegation.apply ? 'delegation' : 'control', current, messages, release);
                    }
                    else {
                        fiber.ctx.effect(() => release, 'nativeCollab.delegationAdmission()');
                    }
                }
                catch (error) {
                    restore?.();
                    throw error;
                }
                contexts.add(dispose);
                adapted.add(fiber);
            }
            return spawn ? { ...value, modelSelection: true, modelDiscovery: true } : raw;
        }, { global: true, prepend: true });
    }
    /** Read-only ratings summary for the owner's plugin settings page. */
    readModelRatings(signal) {
        this.assertOwner();
        try {
            return ratingsStatus(this.ratings.snapshot, this.authorizedRoutes(), this.ratings.error, this.unrestrictedModelSource());
        }
        catch (error) {
            return ratingsStatus(undefined, [], error instanceof Error ? error.message : String(error));
        }
    }
    /** Force a catalog refresh for the owner's plugin settings page. */
    async refreshModelRatings(signal) {
        this.assertOwner();
        let failure;
        try {
            await this.ratings.refresh(signal);
        }
        catch (error) {
            // Status carries the error for display; the previous catalog (if any) remains usable.
            if (error instanceof Error && error.name === 'AbortError')
                throw error;
            failure = error instanceof Error ? error.message : String(error);
        }
        return ratingsStatus(this.ratings.snapshot, this.authorizedRoutes(), failure ?? this.ratings.error, this.unrestrictedModelSource());
    }
    unrestrictedModelSource() {
        try {
            return this.preferences().modelSource === 'all';
        }
        catch {
            return false;
        }
    }
    authorizedRoutes() {
        try {
            return this.ctx.get('subagentModelSelection')?.allowedRoutes() ?? [];
        }
        catch {
            return [];
        }
    }
    readCreationPolicy(sessionId, signal) {
        this.assertOwner();
        return this.creation.read(sessionId, signal);
    }
    setCreationPolicy(sessionId, blocked, signal) {
        this.assertOwner();
        return this.creation.set(sessionId, blocked, signal);
    }
    assertOwner() {
        if (this.ctx.invocation?.peer.principal.kind !== 'owner') {
            throw new RemoteError('native-collab/owner-required', 'Subagent creation policy is available only to the user', {});
        }
    }
}
