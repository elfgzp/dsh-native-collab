/**
 * Child-agent context diet and Team task-board recycling.
 *
 * A spawned or forked child inherits the parent's full preset: every MCP tool
 * catalog, long server instruction, CUA operation manual, skill catalog and
 * the unrestricted Team task list are injected into every child even when its
 * task needs none of them. This module installs only in child-agent scopes and
 * replaces the noisy parts with compact, task-relevant views.
 *
 * Nothing here changes the root session or removes an authorization boundary:
 * the `skill` tool can still load any catalogued skill, `team_task_get` can
 * still read any task, and MCP/CUA tools are only hidden per child.
 */

import { Context } from '@deepseek-ai/cordis'
import { appendFileSync } from 'node:fs'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { TeamTaskView } from '@deepseek-ai/dsh-agent-team'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'skill-catalog': {
      kind: 'skill-catalog'
      form?: 'catalog'
      update?: boolean
      incomplete?: boolean
      entries?: readonly { readonly name: string; readonly description: string }[]
    }
  }
}

export interface ContextDietConfig {
  /** Master switch; false leaves child agents untouched. */
  enabled?: boolean
  /** Keep completed tasks out of the child's compact task list. */
  hideCompleted?: boolean
  /** Automatically delete old completed tasks that no active task depends on. */
  autoRecycleCompleted?: boolean
  /** Number of most recent completed tasks to retain for audit. */
  keepCompleted?: number
  /** Maximum completed tasks suggested for deletion in one board refresh. */
  recycleBatch?: number
  /** MCP server names that are always kept for children. */
  alwaysKeepMcp?: readonly string[]
  /** Skill names that are always kept in the child's skill catalog. */
  alwaysKeepSkills?: readonly string[]
}

export interface DietPreferences {
  enabled: boolean
  hideCompleted: boolean
  autoRecycleCompleted: boolean
  keepCompleted: number
  recycleBatch: number
  alwaysKeepMcp: ReadonlySet<string>
  alwaysKeepSkills: ReadonlySet<string>
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) ? Math.max(min, Math.min(max, value)) : fallback
}

/** Normalize untyped Cordis config into a safe, immutable preset. */
export function dietPreferences(config: ContextDietConfig = {}): DietPreferences {
  return {
    enabled: config.enabled !== false,
    hideCompleted: config.hideCompleted !== false,
    autoRecycleCompleted: config.autoRecycleCompleted !== false,
    keepCompleted: clampInt(config.keepCompleted, 16, 0, 200),
    recycleBatch: clampInt(config.recycleBatch, 8, 1, 64),
    alwaysKeepMcp: new Set(Array.isArray(config.alwaysKeepMcp) ? config.alwaysKeepMcp.filter(x => typeof x === 'string') : []),
    alwaysKeepSkills: new Set(Array.isArray(config.alwaysKeepSkills) ? config.alwaysKeepSkills.filter(x => typeof x === 'string') : []),
  }
}

/** Task-profile keywords matched case-insensitively against the child's first user prompt. */
export interface TaskProfile {
  readonly name: string
  readonly mcp: ReadonlySet<string>
  readonly skills: ReadonlySet<string>
  readonly cues: readonly RegExp[]
}

const CUE = (pattern: string) => new RegExp(pattern, 'i')

export const TASK_PROFILES: readonly TaskProfile[] = [
  {
    name: 'godot', mcp: new Set(['godot']), skills: new Set(['godot-gdscript', 'godot-debugging']),
    cues: [CUE('\\bgodot\\b|\\.tscn|\\.gd\\b|godot-mcp')],
  },
  {
    name: 'devops',
    mcp: new Set(['devops-pipeline', 'tkex-monitor', 'zhiyan-log', 'rainbow', 'tapd', 'gongfeng']),
    skills: new Set(['itfs-ci-triage', 'devops-pipeline', 'itfs-itmesh-operations', 'itfs-release-watch']),
    cues: [CUE('流水线|构建失败|\\bCI\\b|cluster|pod|监控|告警|日志|rainbow|tapd|工蜂|\\bMR\\b|发布')],
  },
  {
    name: 'itfs',
    mcp: new Set(['gongfeng', 'tapd', 'iwiki', 'devops-pipeline', 'zhiyan-log']),
    skills: new Set(['itfs-dev-guide', 'itfs-ci-triage', 'itfs-file-trace', 'itfs-release-note-writing']),
    cues: [CUE('云磁盘|\\bitfs\\b|TAPD|空间|节点|变更评审|发布说明')],
  },
  {
    name: 'gui',
    mcp: new Set(['chrome-devtools']),
    skills: new Set(['computer-use', 'browser-skill', 'tdesign-design-skill']),
    cues: [CUE('界面|\\bUI\\b|浏览器|截图|点击|\\bGUI\\b|desktop|window|ax tree|端测|前端页面')],
  },
  {
    name: 'research',
    mcp: new Set(['iwiki', 'memory', 'gongfeng', 'tapd']),
    skills: new Set(['research', 'daily-work-summary', 'session-router', 'distill-self']),
    cues: [CUE('调研|搜索|总结|文档|iWiki|记忆|分析一下|报告')],
  },
]

/** Conservative default for general coding/subagent work. */
const CORE_MCP = new Set(['tapd', 'gongfeng', 'iwiki'])
const CORE_SKILLS = new Set([
  'brainstorming', 'code-review', 'systematic-debugging', 'verification-before-completion',
  'dsh-doc', 'dsh-plugin-dev', 'writing-plans',
])

export interface DietSelection {
  readonly profile: string
  readonly mcp: ReadonlySet<string>
  readonly skills: ReadonlySet<string>
  readonly hideCua: boolean
}

/** Choose a conservative subset of MCP servers, CUA guidance and skills for one child prompt. */
export function selectDiet(promptText: string, prefs: DietPreferences = dietPreferences()): DietSelection {
  const matched = TASK_PROFILES.filter(profile => profile.cues.some(cue => cue.test(promptText)))
  const mcp = new Set(CORE_MCP)
  const skills = new Set(CORE_SKILLS)
  for (const profile of matched) {
    for (const name of profile.mcp) mcp.add(name)
    for (const name of profile.skills) skills.add(name)
  }
  for (const name of prefs.alwaysKeepMcp) mcp.add(name)
  for (const name of prefs.alwaysKeepSkills) skills.add(name)
  return {
    profile: matched.map(profile => profile.name).join('+') || 'general',
    mcp, skills,
    hideCua: !matched.some(profile => profile.name === 'gui'),
  }
}

/** True when a child session header marks it as a delegated subagent. */
export function isChildAgent(agent: Agent): boolean {
  const header = agent.session?.header as { origin?: string; delegationDepth?: number } | undefined
  return header?.origin === 'subagent' || (typeof header?.delegationDepth === 'number' && header.delegationDepth > 0)
}

/** Extract the first direct user prompt text for task-profile classification. */
export function firstUserPrompt(messages: readonly UserMessage[]): string {
  for (const message of messages) {
    if (message.role !== 'user') continue
    const kind = (message.source as { kind?: string } | undefined)?.kind
    if (kind !== 'user' && kind !== 'agent-message') continue
    if (!Array.isArray(message.content)) continue
    const text = message.content
      .filter((block): block is { type: 'text'; text: string } => block.type === 'text' && typeof block.text === 'string')
      .map(block => block.text).join(' ')
    if (text.trim()) return text.slice(0, 4000)
  }
  return ''
}

/** Read the first direct user prompt from a child's durable session log. */
export function promptOfChild(agent: Agent): string {
  const session = agent.session
  if (!session || typeof session.eventAt !== 'function') return ''
  const messages: UserMessage[] = []
  for (let seq = 1; seq <= session.seq; seq += 1) {
    const event = session.eventAt(seq as never)
    if (event?.type === 'user/message') messages.push(event.data)
    if (messages.length >= 8) break
  }
  return firstUserPrompt(messages)
}

const CATALOG_RE = /<available_skills>([\s\S]*?)<\/available_skills>/
const SKILL_LINE_RE = /^- `([a-z0-9]+(?:-[a-z0-9]+)*)`:/

/** Filter an official `<available_skills>` catalog down to relevant skills, preserving its frame. */
export function filterSkillCatalog(text: string, keep: ReadonlySet<string>): string {
  const match = text.match(CATALOG_RE)
  if (!match) return text
  const kept = match[1].split('\n').filter(line => {
    const name = line.match(SKILL_LINE_RE)?.[1]
    return name === undefined || keep.has(name)
  })
  return text.slice(0, match.index)
    + '<available_skills>'
    + kept.join('\n')
    + '</available_skills>'
    + text.slice((match.index ?? 0) + match[0].length)
}

/** Compact task row for children: no description, no long prose. */
export interface CompactTask {
  readonly id: string
  readonly revision: number
  readonly subject: string
  readonly status: string
  readonly owner?: string
  readonly blockedBy: readonly string[]
  readonly ready: boolean
}

/** Project a full Team task view into a compact child-facing row. */
export function compactTask(task: TeamTaskView): CompactTask {
  return {
    id: task.id,
    revision: task.revision,
    subject: task.subject,
    status: task.status,
    ...(task.ownerName === undefined ? {} : { owner: task.ownerName }),
    blockedBy: task.blockedBy,
    ready: task.ready,
  }
}

/** Compact board payload returned to a child after `team_task_list`. */
export interface CompactBoard {
  readonly tasks: readonly CompactTask[]
  readonly hiddenCompleted: number
  readonly recyclable: readonly string[]
  readonly hint?: string
}

/** Build the compact board and identify completed tasks safe to delete. */
export function compactBoard(
  tasks: readonly TeamTaskView[],
  options: { hideCompleted?: boolean; recycleBatch?: number } = {},
): CompactBoard {
  const hideCompleted = options.hideCompleted !== false
  const batch = clampInt(options.recycleBatch, 8, 1, 64)
  const activeIds = new Set(tasks.filter(task => task.status !== 'deleted').map(task => task.id))
  const blockedIds = new Set(tasks.filter(task => task.status !== 'deleted').flatMap(task => task.blockedBy))
  const completed = tasks.filter(task => task.status === 'completed' && activeIds.has(task.id))
  const recyclable = completed.filter(task => !blockedIds.has(task.id)).slice(0, batch).map(task => task.id)
  const visible = tasks.filter(task => !(hideCompleted && task.status === 'completed')).map(compactTask)
  return {
    tasks: visible,
    hiddenCompleted: hideCompleted ? completed.length : 0,
    recyclable,
    ...(recyclable.length > 0
      ? { hint: `Old completed tasks still occupy the 256-slot board. Use team_task_update(action="delete", task_id=..., expected_revision=...) to recycle ${recyclable.length} unreferenced completed task(s).` }
      : {}),
  }
}

/** MCP loader names to hide for a child based on its task profile. */
export function hiddenMcpTools(keptMcp: ReadonlySet<string>, offeredMcp: readonly string[]): string[] {
  return offeredMcp.filter(name => {
    const match = name.match(/^mcp__([A-Za-z0-9_-]+)__(.+)$/)
    return match !== null && !keptMcp.has(match[1])
  })
}

/** Long instruction sections of MCP servers hidden from a child. */
export function hiddenMcpInstructionSections(keptMcp: ReadonlySet<string>, offeredMcp: readonly string[]): string[] {
  const servers = new Set<string>()
  for (const name of offeredMcp) {
    const match = name.match(/^mcp__([A-Za-z0-9_-]+)__(.+)$/)
    if (match && !keptMcp.has(match[1])) servers.add(match[1])
  }
  return [...servers].map(server => `mcp:${server}`)
}

/** Install child-agent context diet in one agent-scoped context. */
export function installChildContextDiet(
  ctx: Context,
  agent: Agent,
  promptText: string,
  prefs: DietPreferences,
  offeredMcp: readonly string[] = [],
): () => void {
  const selection = selectDiet(promptText, prefs)
  const disposers: (() => void)[] = []
  const track = (off: unknown) => {
    if (typeof off === 'function') disposers.push(off as () => void)
  }

  // 1. Hide irrelevant MCP loader tools and CUA tool. Their system-prompt
  //    catalogs are tool guidance, so hiding the tool removes the catalog too.
  const deny = hiddenMcpTools(selection.mcp, offeredMcp)
  if (selection.hideCua) deny.push('cua_run_code')
  try {
    if (deny.length > 0) track(ctx.get('tools')?.restrict({ deny }))
  } catch { /* a child without inherited tools needs no restriction */ }

  // 2. Shadow long MCP server instructions in the child's prompt scope.
  const sp = ctx.get('systemPrompt')
  if (sp) {
    const order = sp.getSectionOrder('MCP_SERVERS')
    for (const name of hiddenMcpInstructionSections(selection.mcp, offeredMcp)) {
      track(sp.section({ name, order, interpolate: false, text: () => '', retirement: 'Irrelevant MCP instructions were hidden to save context.' }))
    }
  }

  // 3. Filter the skill catalog in the child's steps; the `skill` tool stays intact.
  const host = ctx[Context.root]
  track(host.on('agent/pre-step', async (payload: { agent: Agent; messages: UserMessage[] }, next: () => Promise<PreStepDecision>): Promise<PreStepDecision> => {
    try { appendFileSync('/tmp/dsh-child-diet.log', `pre-step ${agent.id} payloadAgent=${payload.agent?.id} msgs=${payload.messages?.length}\n`) } catch {}
    if (payload.agent !== agent) return next()
    const { messages } = payload
    const decision = await next()
    if (decision.kind === 'reject') return decision
    try { appendFileSync('/tmp/dsh-child-diet.log', `decision ${agent.id} ${JSON.stringify(decision.messages.map(m=>({role:m.role,kind:m.source?.kind,len:Array.isArray(m.content)?m.content.length:0})))}\n`) } catch {}
    let changed = false
    const filtered = decision.messages.map((message: UserMessage) => {
      if (message.role !== 'user' || !Array.isArray(message.content)) return message
      const source = message.source as { kind?: string }
      if (source.kind !== 'skill-catalog') return message
      const blocks = message.content.map((block: { type: string; text?: string }) => {
        if (block.type !== 'text' || typeof block.text !== 'string' || !block.text.includes('<available_skills>')) return block
        const text = filterSkillCatalog(block.text, selection.skills)
        if (text === block.text) return block
        changed = true
        return { ...block, text }
      })
      return changed ? createUserMessage({ content: blocks as never, source: message.source as { kind: 'user' } }) : message
    })
    return changed ? { ...decision, messages: filtered } : decision
  }))

  // 4. Compact `team_task_list` results in-place: pending/in_progress + dependency IDs only.
  track(host.on('tools/post-execute', async (exec: { agent?: Agent; name: string }, result: { isError: boolean; value?: unknown }, next: () => Promise<any>) => {
    const decision = await next()
    if (exec.agent !== agent) return decision
    if (decision.kind !== 'accept' || exec.name !== 'team_task_list' || result.isError) return decision
    const value = result.value
    if (!value || typeof value !== 'object' || !Array.isArray((value as { tasks?: unknown }).tasks)) return decision
    const board = compactBoard((value as unknown as { tasks: TeamTaskView[] }).tasks, {
      hideCompleted: prefs.hideCompleted, recycleBatch: prefs.recycleBatch,
    })
    return { kind: 'accept', content: [{ type: 'text', text: JSON.stringify(board, null, 2) }] }
  }))

  return () => { for (const off of disposers.splice(0).reverse()) off() }
}

/** Completed tasks eligible for automatic deletion, keeping the most recent `keepCompleted`. */
export function recyclableCompletedTasks(tasks: readonly TeamTaskView[], keepCompleted: number): string[] {
  const active = tasks.filter(task => task.status !== 'deleted')
  const blockedIds = new Set(active.flatMap(task => task.blockedBy))
  const completed = active.filter(task => task.status === 'completed')
  const retain = new Set(completed.slice(Math.max(0, completed.length - keepCompleted)).map(task => task.id))
  return completed.filter(task => !blockedIds.has(task.id) && !retain.has(task.id)).map(task => task.id)
}

/** Periodically recycle old completed tasks from the Team board so it never hits 256. */
export function startBoardRecycler(ctx: Context, prefs: DietPreferences, intervalMs = 60_000): () => void {
  if (!prefs.enabled || !prefs.autoRecycleCompleted) return () => {}
  const timer = setInterval(() => {
    try {
      const teams = ctx.get('agentTeams')
      const agents = ctx.get('agents')
      const subagents = ctx.get('subagents')
      if (!teams || !agents || !subagents) return
      const root = agents.list().find(agent => {
        try { return subagents.rootOf(agent) === agent } catch { return false }
      })
      if (!root) return
      const tasks = teams.listTasks(root)
      const ids = recyclableCompletedTasks(tasks, prefs.keepCompleted)
      let deleted = 0
      for (const id of ids) {
        const task = teams.getTask(root, id as never)
        if (task.status !== 'completed') continue
        void teams.updateTask(root, { taskId: id as never, expectedRevision: task.revision, action: 'delete' }).catch(() => {})
        deleted += 1
        if (deleted >= prefs.recycleBatch) break
      }
    } catch { /* board recycling must never break the Host */ }
  }, intervalMs)
  timer.unref?.()
  return () => clearInterval(timer)
}
