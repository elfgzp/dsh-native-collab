import { defineTool } from '@deepseek-ai/dsh-tools';
import { matchRating, rankModels, recommendationSummary, recommendAuthorized, scoreForKind, summarizeRating } from './model-ratings.js';
export const RATINGS_TOOL = 'get_model_ratings';
export const TASK_KINDS = ['cheap', 'coding', 'frontend', 'agentic', 'reasoning'];
const TASK_ALIASES = {
    cheap: 'cheap', simple: 'cheap', cost: 'cheap', budget: 'cheap',
    coding: 'coding', code: 'coding', engineering: 'coding',
    frontend: 'frontend', ui: 'frontend', design: 'frontend', web: 'frontend', website: 'frontend',
    agentic: 'agentic', agent: 'agentic', long: 'agentic',
    reasoning: 'reasoning', general: 'reasoning', intelligence: 'reasoning',
};
function routeKey(route) { return `${route.provider}/${route.model}`; }
function routeLine(route, catalog, authorized) {
    const key = routeKey(route);
    const marker = authorized.has(key) ? 'authorized' : 'not authorized';
    const match = matchRating(route.provider, route.model, catalog);
    if (!match)
        return `- ${key} [${marker}] — unrated: no third-party rating matched (do not invent a score)`;
    const snapshot = match.matchedBy === 'snapshot' ? ` [${match.note}]` : '';
    return `- ${key} [${marker}] — ${match.rating.name}: ${summarizeRating(match.rating)}${snapshot}`;
}
/** Render the model-facing ratings report from a catalog snapshot. Pure and synchronous. */
export function renderRatingsReport(catalog, request = {}, authorized = []) {
    if (catalog === undefined) {
        return 'Model ratings are not loaded yet (no cached catalog and the last download failed). Use list_subagent_models for routes authorized by DSH; do not invent third-party scores.';
    }
    const ratedCount = catalog.models.filter(model => model.rated).length;
    const header = `Third-party ratings: OpenRouter model catalog (Artificial Analysis indices + Design Arena Elo), fetched ${catalog.fetchedAt}; ${ratedCount} of ${catalog.models.length} listed models carry benchmark scores.`;
    const authorizedSet = new Set(authorized.map(routeKey));
    const lines = [header];
    const limit = Math.max(1, Math.min(request.limit ?? 5, 20));
    const task = request.task?.trim().toLowerCase();
    if (task) {
        const kind = TASK_ALIASES[task];
        if (!kind)
            return `${header}\nUnknown task kind "${request.task}". Use one of: ${TASK_KINDS.join(', ')}.`;
        lines.push(`Ranked by "${kind}" fit across the full catalog:`);
        const ranked = rankModels(catalog, kind, limit);
        if (ranked.length === 0)
            lines.push('- No rated models matched this task.');
        for (const item of ranked)
            lines.push(`- ${item.slug} — ${item.name}: ${item.evidence}`);
        lines.push('Your authorized routes ranked for this task (pass provider + model to subagent):');
        const picks = recommendAuthorized(catalog, kind, authorized);
        if (picks.length === 0)
            lines.push('- (no authorized route has matching benchmark evidence for this task)');
        for (const pick of picks) {
            lines.push(`- ${pick.provider}/${pick.model} → ${pick.ratingSlug}: ${pick.evidence}${pick.matchedBy === 'snapshot' ? ` [${pick.note}]` : ''}`);
        }
        if (authorized.length === 0)
            lines.push('(user model selection is disabled or no route is allowed; ask the user before choosing a different model)');
        lines.push('If the top-rated model is not authorized, choose the best authorized alternative above or ask the user to authorize the top pick. Never invent scores for unrated models.');
        return lines.join('\n');
    }
    const query = request.query?.trim();
    if (query) {
        const needle = query.toLowerCase();
        const matches = catalog.models
            .filter(model => !model.slug.startsWith('~') && (model.slug.toLowerCase().includes(needle) || model.name.toLowerCase().includes(needle)))
            .slice(0, limit);
        lines.push(`Catalog models matching "${query}":`);
        if (matches.length === 0)
            lines.push('- No models matched. Try a shorter fragment such as "kimi", "minimax", "deepseek" or "hy4".');
        for (const model of matches) {
            const route = authorized.find(item => matchRating(item.provider, item.model, catalog)?.rating.slug === model.slug);
            lines.push(`- ${model.slug} — ${model.name}${route ? ` [authorized as ${routeKey(route)}]` : ''}: ${summarizeRating(model)}${model.rated ? '' : ' (unrated; present in catalog but no benchmark scores)'}`);
        }
        return lines.join('\n');
    }
    lines.push('Call again with task="cheap"|"coding"|"frontend"|"agentic"|"reasoning" to rank the full catalog, or query="<model name>" to look up a specific model. Ratings are guidance only; prefer authorized routes and never invent a score for an unrated model.');
    lines.push('Authorized child routes and their ratings:');
    if (authorized.length === 0)
        lines.push('- (none: user model selection is disabled or no route is allowed)');
    for (const route of authorized)
        lines.push(routeLine(route, catalog, authorizedSet));
    return lines.join('\n');
}
/** Short live guidance appended to the delegation prompt; empty until ratings are loaded. */
export function ratingsGuidance(catalog, authorized, unrestricted = false) {
    if (catalog === undefined || (authorized.length === 0 && !unrestricted))
        return '';
    const authorizedSet = new Set(authorized.map(routeKey));
    const lines = [
        'Third-party model ratings for choosing a subagent model by task difficulty (Artificial Analysis indices and Design Arena Elo via OpenRouter; guidance only, DSH still enforces authorization):',
        recommendationSummary(catalog),
    ];
    const matched = authorized.map(route => routeLine(route, catalog, authorizedSet));
    if (unrestricted) {
        lines.push('Your subagent model source is set to "all": any registered provider/model can be passed to subagent provider/model (official adapters still validate the exact route). Explicitly allowed routes:', ...(matched.length ? matched : ['- (none configured)']));
    }
    else {
        lines.push('Your currently authorized child routes (only these may be passed to subagent provider/model):', ...matched);
    }
    const picks = [];
    for (const kind of TASK_KINDS) {
        const [best] = recommendAuthorized(catalog, kind, authorized);
        if (best)
            picks.push(`${kind}: ${best.provider}/${best.model} (${best.evidence})`);
    }
    if (picks.length)
        lines.push('Best authorized route per task kind:', ...picks.map(line => `- ${line}`));
    lines.push('Pick among authorized routes by task difficulty; if the top-rated model for the task is not authorized, use the best authorized alternative or ask the user to authorize it. Call get_model_ratings(task="cheap"|"coding"|"frontend"|"agentic"|"reasoning") or query="<name>" for the full catalog and scores. Never invent scores for unrated routes.');
    return lines.join('\n');
}
/** Register the rating lookup tool. Returns the tool disposer. */
export function registerModelRatingsTool(ctx, store, currentRoutes) {
    return ctx.tools.register(defineTool({
        name: RATINGS_TOOL,
        host: 'independent',
        description: 'Look up third-party benchmark ratings to choose a subagent model by task difficulty. '
            + 'task: cheap (simple well-scoped coding edits at low cost), coding (general engineering), '
            + 'frontend (UI/design work, Design Arena Elo), agentic (long tool-using tasks), reasoning (hard cross-domain problems). '
            + 'query: name or slug fragment to search the full model catalog. With no arguments, lists authorized routes and their ratings.',
        parameters: {
            task: { type: 'string', description: 'Task kind: cheap, coding, frontend, agentic or reasoning.' },
            query: { type: 'string', description: 'Model name or slug fragment to search the full catalog.' },
            limit: { type: 'integer', description: 'Maximum models to return (1-20, default 5).' },
        },
        output: {
            schema: { type: 'string' },
            render: (_args, result) => [{ type: 'text', text: result }],
        },
        isConcurrencySafe: () => true,
        async execute(args, exec) {
            const { task, query, limit } = args;
            let catalog;
            try {
                catalog = await store.get(exec.signal);
            }
            catch {
                catalog = store.snapshot;
            }
            return renderRatingsReport(catalog, { task, query, limit }, currentRoutes());
        },
    }));
}
/** Guidance section name used in the system prompt. */
export const RATINGS_GUIDANCE_SECTION = 'native-collab:model-ratings';
/**
 * Register the dynamic guidance section in the plugin scope. Text is empty
 * until a rated catalog is loaded, so no-ratings contexts stay unchanged.
 */
export function registerRatingsGuidance(ctx, store, currentRoutes, unrestricted = () => false) {
    if (!ctx.get('systemPrompt'))
        return () => { };
    const disposeTool = registerModelRatingsTool(ctx, store, currentRoutes);
    let disposeSection;
    try {
        disposeSection = ctx.systemPrompt.section({
            name: RATINGS_GUIDANCE_SECTION,
            order: ctx.systemPrompt.getSectionOrder('TOOL_SUBAGENT'),
            interpolate: false,
            text: () => {
                try {
                    return ratingsGuidance(store.snapshot, currentRoutes(), unrestricted());
                }
                catch {
                    return '';
                }
            },
        });
    }
    catch (error) {
        disposeTool();
        throw error;
    }
    return () => { disposeSection?.(); disposeTool(); };
}
const TASK_TITLES = {
    cheap: 'Simple coding edits',
    coding: 'Coding and debugging',
    frontend: 'Frontend and UI',
    agentic: 'Long agentic tasks',
    reasoning: 'Hard reasoning',
};
/** Build the status view consumed by the plugin settings page. */
export function ratingsStatus(catalog, authorized, error, unrestricted = false) {
    if (catalog === undefined) {
        return {
            loaded: false, ratedCount: 0, totalCount: 0, ...(error === undefined ? {} : { error }),
            recommendations: [], authorized: [], bestAuthorized: [], unrestricted,
        };
    }
    const authorizedKeys = new Set(authorized.map(routeKey));
    const recommendations = TASK_KINDS.map(task => ({
        task, title: TASK_TITLES[task],
        models: rankModels(catalog, task, 3).map(model => ({
            slug: model.slug, name: model.name, evidence: model.evidence,
            authorized: authorized.some(route => matchRating(route.provider, route.model, catalog)?.rating.slug === model.slug),
        })),
    }));
    const authorizedView = authorized.map(route => {
        const match = matchRating(route.provider, route.model, catalog);
        return {
            provider: route.provider, model: route.model,
            ...(match ? { summary: summarizeRating(match.rating), matchedBy: match.matchedBy } : {}),
            ...(match?.note ? { note: match.note } : {}),
        };
    });
    const bestAuthorized = TASK_KINDS.flatMap(task => {
        const [best] = recommendAuthorized(catalog, task, authorized);
        return best ? [{ task, provider: best.provider, model: best.model, evidence: best.evidence }] : [];
    });
    return {
        loaded: true,
        ratedCount: catalog.models.filter(model => model.rated).length,
        totalCount: catalog.models.length,
        fetchedAt: catalog.fetchedAt, source: catalog.source,
        ...(error === undefined ? {} : { error }),
        recommendations, authorized: authorizedView, bestAuthorized, unrestricted,
    };
}
