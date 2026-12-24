import test from 'node:test'
import assert from 'node:assert/strict'
import { fixture } from './native-fixture.mjs'
import {
  dietPreferences, selectDiet, filterSkillCatalog, compactTask, compactBoard,
  hiddenMcpTools, recyclableCompletedTasks, installChildContextDiet,
} from '../dist/native/context-diet.js'

const task = (id, status, extra = {}) => ({
  id, revision: 1, subject: `Subject ${id}`, description: `Long description for ${id} `.repeat(80),
  status, ownerName: status === 'in_progress' ? 'worker' : undefined,
  blockedBy: [], ready: status === 'pending', writeScopes: [], ...extra,
})

const catalog = (names) => '<system-reminder>\nThe following skills are available:\n<available_skills>\n'
  + names.map(name => `- \`${name}\`: ${name} routing description that is long`).join('\n')
  + '\n</available_skills>\nUse the skill tool.\n</system-reminder>'

test('diet preferences normalize bounds and keep lists', () => {
  const prefs = dietPreferences({
    enabled: false, hideCompleted: false, autoRecycleCompleted: false,
    keepCompleted: 999, recycleBatch: 0,
    alwaysKeepMcp: ['chrome-devtools'], alwaysKeepSkills: ['my-skill'],
  })
  assert.equal(prefs.enabled, false)
  assert.equal(prefs.hideCompleted, false)
  assert.equal(prefs.autoRecycleCompleted, false)
  assert.equal(prefs.keepCompleted, 200)
  assert.equal(prefs.recycleBatch, 1)
  assert.ok(prefs.alwaysKeepMcp.has('chrome-devtools'))
  assert.ok(prefs.alwaysKeepSkills.has('my-skill'))
})

test('task profiles select relevant MCP, skills and CUA conservatively', () => {
  const plain = selectDiet('Fix a small bug in the rating module')
  assert.equal(plain.profile, 'general')
  assert.equal(plain.hideCua, true)
  assert.ok(plain.mcp.has('tapd') && plain.mcp.has('gongfeng'))
  assert.ok(!plain.mcp.has('rainbow') && !plain.mcp.has('godot') && !plain.mcp.has('chrome-devtools'))

  const gui = selectDiet('端测一下页面 UI 截图并点击按钮')
  assert.equal(gui.profile, 'gui')
  assert.equal(gui.hideCua, false)
  assert.ok(gui.mcp.has('chrome-devtools'))
  assert.ok(!gui.mcp.has('godot'))

  const devops = selectDiet('CI 流水线挂了，查一下 pod 监控日志')
  assert.equal(devops.profile, 'devops')
  assert.ok(devops.mcp.has('devops-pipeline') && devops.mcp.has('tkex-monitor'))

  const forced = selectDiet('Fix a small bug', dietPreferences({ alwaysKeepMcp: ['godot'], alwaysKeepSkills: ['godot-gdscript'] }))
  assert.ok(forced.mcp.has('godot'))
  assert.ok(forced.skills.has('godot-gdscript'))
})

test('skill catalog filtering keeps frame and relevant names', () => {
  const input = catalog(['brainstorming', 'godot-gdscript', 'code-review', 'itfs-ci-triage'])
  const out = filterSkillCatalog(input, new Set(['brainstorming', 'code-review']))
  assert.ok(out.includes('<available_skills>'))
  assert.ok(out.includes('`brainstorming`'))
  assert.ok(out.includes('`code-review`'))
  assert.ok(!out.includes('`godot-gdscript`'))
  assert.ok(!out.includes('`itfs-ci-triage`'))
  assert.ok(out.includes('Use the skill tool.'))
})

test('compact board drops descriptions and completed tasks, flags recyclable ids', () => {
  const tasks = [
    task('task-1', 'completed'),
    task('task-2', 'completed'),
    task('task-3', 'in_progress'),
    task('task-4', 'pending', { blockedBy: ['task-2'] }),
  ]
  const board = compactBoard(tasks, { hideCompleted: true, recycleBatch: 8 })
  assert.deepEqual(board.tasks.map(t => t.id), ['task-3', 'task-4'])
  assert.ok(!JSON.stringify(board).includes('Long description'))
  assert.equal(board.hiddenCompleted, 2)
  assert.deepEqual(board.recyclable, ['task-1'])
  assert.match(board.hint ?? '', /team_task_update/)
  assert.equal(compactTask(tasks[2]).owner, 'worker')
})

test('recycler keeps recent completed tasks and never deletes a blocker', () => {
  const tasks = [
    task('task-1', 'completed'),
    task('task-2', 'completed'),
    task('task-3', 'completed'),
    task('task-4', 'pending', { blockedBy: ['task-3'] }),
  ]
  assert.deepEqual(recyclableCompletedTasks(tasks, 1), ['task-1', 'task-2'])
  assert.deepEqual(recyclableCompletedTasks(tasks, 0), ['task-1', 'task-2'])
})

test('hiddenMcpTools only hides loaders of unused servers', () => {
  const offered = ['mcp__gongfeng__load_tools', 'mcp__godot__load_tools', 'mcp__rainbow__load_tools', 'read']
  assert.deepEqual(hiddenMcpTools(new Set(['gongfeng']), offered), ['mcp__godot__load_tools', 'mcp__rainbow__load_tools'])
})

test('installChildContextDiet restricts irrelevant MCP tools and CUA tool', async t => {
  const f = await fixture({}, { startup: true })
  t.after(() => f.dispose())
  const prefs = dietPreferences()
  const off = installChildContextDiet(
    f.child.ctx, f.child, 'Fix a small bug with godot .tscn file', prefs,
    ['mcp__gongfeng__load_tools', 'mcp__godot__load_tools', 'mcp__rainbow__load_tools'],
  )
  t.after(off)
  const hidden = ['mcp__rainbow__load_tools', 'cua_run_code']
  assert.deepEqual(hiddenMcpTools(selectDiet('Fix a small bug with godot .tscn file', prefs).mcp,
    ['mcp__gongfeng__load_tools', 'mcp__godot__load_tools', 'mcp__rainbow__load_tools']),
    ['mcp__rainbow__load_tools'])
  assert.doesNotThrow(() => f.child.ctx.get('tools').restrict({ deny: hidden }))
})
