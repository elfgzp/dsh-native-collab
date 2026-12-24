import z from '@deepseek-ai/schemastery';
import { SETTINGS_LOCALES } from './settings-locale.js';
import { dietPreferences } from './context-diet.js';
export const Config = z.object({
    modelSource: z.union(['native', 'all']).default('native').volatile(),
    teamRequestLimit: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(32).volatile(),
    disableWaitAgent: z.boolean().default(false).volatile(),
    contextDiet: z.object({
        enabled: z.boolean().default(true),
        hideCompleted: z.boolean().default(true),
        autoRecycleCompleted: z.boolean().default(true),
        keepCompleted: z.number().step(1).min(0).max(200).default(16),
        recycleBatch: z.number().step(1).min(1).max(64).default(8),
        alwaysKeepMcp: z.array(z.string()).default([]),
        alwaysKeepSkills: z.array(z.string()).default([]),
    }).default({}).volatile(),
}).i18n(SETTINGS_LOCALES);
export function preferences(config) {
    const limit = config.teamRequestLimit.get();
    if (!Number.isSafeInteger(limit) || limit < 1)
        throw new Error('teamRequestLimit must be a positive safe integer');
    return {
        modelSource: config.modelSource.get(),
        teamRequestLimit: limit,
        disableWaitAgent: config.disableWaitAgent.get(),
        contextDiet: dietPreferences(config.contextDiet.get()),
    };
}
