// Slack Follow-ups: a pane of Slack thread follow-ups grouped by Jira epic, with reminders,
// new-reply checks and a reaction inbox. Data lives in $.store (across sessions) and is
// mirrored into $.state for drawing. Slack and Jira go through the claude.ai connectors.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, ToolCallResult } from 'claude-code'

import type { Data, DueTarget, FollowUp, InboxItem, View } from '../types'
import * as M from './model'

type $ = EngineInterface

const PANE = 'slack-followups'
const TITLE = 'Slack Follow-ups'
const STORE_KEY = 'data'
/** Widened to string: the loaded mod's own tool types make a literal matcher too deep to check. */
const TOOL_ADD: string = 'mcp__slack-followups__followup_add'
const TOOL_LIST: string = 'mcp__slack-followups__followups_list'
const TOOL_DIAGNOSE: string = 'mcp__slack-followups__followups_diagnose'
const EPIC_TTL = 3600e3
const RUN_STALE_MS = 180e3
/** A neutral tint that reads on dark and light themes alike: unread rows, and any row under the pointer. */
const UNREAD_BG = 'rgba(128, 128, 128, 0.22)'
const UNREAD_HOVER_BG = 'rgba(128, 128, 128, 0.3)'
const HOVER_BG = 'rgba(128, 128, 128, 0.12)'
/** Overdue badges, as in the Orca panel: a filled pill per epic, an outlined one per row. */
const OVERDUE_FILL = '#a04a47'
const OVERDUE_TINT = 'rgba(214, 90, 85, 0.22)'
const OVERDUE_TEXT = '#ef7f78'

const EMPTY_VIEW: View = {
  formOpen: false,
  formEpic: '',
  formSlack: '',
  formComment: '',
  formDue: undefined,
  error: null,
  picker: null,
  pickerText: '',
  menuFor: null,
  editing: null,
  collapsed: [],
  showClosed: false,
  showSettings: false,
  inboxMove: null,
  inboxEdit: null,
  suggesting: null,
  busy: false,
}

const dataAtom = atom({ plugin: 'slack-followups', key: 'data' } as const, M.emptyData(), { shape: 'data-1' })
const viewAtom = atom({ plugin: 'slack-followups', key: 'view' } as const, EMPTY_VIEW, { shape: 'view-1' })
const nowAtom = atom({ plugin: 'slack-followups', key: 'now' } as const, 0)

// ---- storage ----------------------------------------------------------------

let queue: Promise<unknown> = Promise.resolve()
/** Every read-modify-write of the store runs one at a time, or changes get lost. */
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn)
  queue = run.catch(() => undefined)
  return run
}

const loadData = async ($: $) => M.normalizeData(await $.store.get(STORE_KEY))

/** Reads the store (another session may have written it), applies `fn`, writes back and redraws. */
function mutate($: $, fn: (d: Data) => Data): Promise<Data> {
  return serial(async () => {
    const before = await loadData($)
    const after = fn(before)
    if (after !== before) await $.store.set(STORE_KEY, after)
    await update($, dataAtom, () => after)
    showStatus($, after)
    return after
  })
}

const setView = ($: $, patch: Partial<View> | ((v: View) => Partial<View>)) =>
  update($, viewAtom, (v) => ({ ...(v ?? EMPTY_VIEW), ...(typeof patch === 'function' ? patch(v ?? EMPTY_VIEW) : patch) }))

const changeItem = ($: $, id: string, fn: (i: FollowUp) => FollowUp) =>
  mutate($, (d) => ({ ...d, items: d.items.map((i) => (i.id === id ? fn(i) : i)) }))

function newItem(f: { slackUrl: string; epicKey: string; comment: string }, dueAt: number | null): FollowUp {
  const now = Date.now()
  return { id: `${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`, ...f, dueAt, createdAt: now, doneAt: null, notifiedAt: null }
}

// ---- status, notifications ----------------------------------------------------

function showStatus($: $, d: Data) {
  const now = Date.now()
  const parts: string[] = []
  const late = M.overdue(d.items, now).length
  const fresh = M.totalNew(d.items)
  if (late) parts.push(`⏰ ${late} overdue`)
  if (fresh) parts.push(`💬 ${fresh} new`)
  if (d.inbox.length) parts.push(`📥 ${d.inbox.length}`)
  $.ui.status(parts.length ? `Follow-ups: ${parts.join(' · ')}` : undefined)
}

/** A native notification by the person's channel; on the desktop app (no channel) through macOS; a toast always. */
async function notify($: $, body: string) {
  $.ui.toast(`Slack Follow-up: ${body}`)
  const sent = await $.ui.notify(body, { title: 'Slack Follow-up' }).catch(() => null)
  if (sent?.isSent) return
  // Slack text goes in as an argument, never as script source.
  await $.process
    .run(['osascript', '-e', 'on run argv', '-e', 'display notification (item 1 of argv) with title (item 2 of argv)', '-e', 'end run', body.slice(0, 200), 'Slack Follow-up'])
    .catch(() => null)
}

async function openUrl($: $, url: string) {
  const r = await $.process.run(['open', url]).catch(() => null)
  if (!r || r.exitCode !== 0) $.ui.toast(`Could not open ${url}`)
}

// ---- connectors -----------------------------------------------------------------

const SERVERS = {
  slack: ['claude.ai Slack', 'slack', 'Slack'],
  jira: ['claude.ai Atlassian MCP', 'claude.ai Atlassian', 'atlassian', 'Atlassian'],
}
const found: Partial<Record<keyof typeof SERVERS, string>> = {}

class ToolError extends Error {}

/** A server that answered this way is not usable (old transport, signed out): try the next one. */
const UNUSABLE = /deprecated|transport|reconnect|not authenticated|authorization/i

/**
 * Servers that serve `tool` in this session, by the tool-name spelling `$.mcp.call` takes
 * (the desktop app names claude.ai connectors by id, not "claude.ai Slack"), then the known names.
 */
async function serversFor($: $, kind: keyof typeof SERVERS, tool: string): Promise<string[]> {
  const listed = await $.tool.list().catch(() => [])
  const suffix = `__${tool}`
  const fromList = listed
    .map((t) => t.name)
    .filter((n) => n.startsWith('mcp__') && n.endsWith(suffix) && !n.startsWith('mcp__slack-followups__'))
    .map((n) => n.slice('mcp__'.length, -suffix.length))
  return [...new Set([...fromList, ...SERVERS[kind]])]
}

/** A connector tool's text; tries each server that has the tool until one answers, then sticks to it. */
async function mcp($: $, kind: keyof typeof SERVERS, tool: string, args: Record<string, unknown>): Promise<string> {
  const names = found[kind] ? [found[kind]!] : await serversFor($, kind, tool)
  let last = 'not connected'
  for (const name of names) {
    try {
      const r = await $.mcp.call(name, tool, args)
      const text = r.content.map((c) => (c.type === 'text' ? String((c as { text?: string }).text ?? '') : '')).join('')
      if (r.isError && UNUSABLE.test(text)) {
        last = text
        if (found[kind] === name) delete found[kind]
        continue
      }
      found[kind] = name
      if (r.isError) throw new ToolError(text.slice(0, 300) || `${tool} failed`)
      return text
    } catch (error) {
      if (error instanceof ToolError) throw error
      if (found[kind] === name) delete found[kind]
      last = error instanceof Error ? error.message : String(error)
    }
  }
  throw new Error(`${kind === 'slack' ? 'Slack' : 'Atlassian'} connector unavailable (${last.slice(0, 160)}). Connect it with /mcp.`)
}

/** Tries each known server name for Slack and Atlassian and reports what each answered. */
async function diagnose($: $): Promise<string> {
  const lines: string[] = []
  const probes: [keyof typeof SERVERS, string, Record<string, unknown>][] = [
    ['slack', 'slack_read_user_profile', { response_format: 'concise' }],
    ['jira', 'getAccessibleAtlassianResources', {}],
  ]
  for (const [kind, tool, args] of probes) {
    for (const name of await serversFor($, kind, tool)) {
      try {
        const r = await $.mcp.call(name, tool, args)
        const text = r.content.map((c) => (c.type === 'text' ? String((c as { text?: string }).text ?? '') : '')).join('')
        lines.push(`${name} / ${tool}: ${r.isError ? 'ERROR ' : 'ok '}${text.slice(0, 200)}`)
      } catch (error) {
        lines.push(`${name} / ${tool}: threw ${error instanceof Error ? error.message : String(error)}`.slice(0, 300))
      }
    }
  }
  const d = await loadData($)
  lines.push(`jiraSite=${d.jiraSite} jiraError=${d.jiraError ?? null} lastCheck=${d.meta.lastRunAt} checkError=${d.meta.lastError}`)
  return lines.join('\n')
}

// ---- reminders, epics -------------------------------------------------------------

async function remind($: $) {
  const now = Date.now()
  let due: FollowUp[] = []
  await mutate($, (d) => {
    due = M.overdue(d.items, now).filter((i) => i.notifiedAt === null)
    if (!due.length) return d
    const ids = new Set(due.map((i) => i.id))
    return { ...d, items: d.items.map((i) => (ids.has(i.id) ? { ...i, notifiedAt: now } : i)) }
  })
  if (due.length > 1) await notify($, `${due.length} follow-ups are due`)
  else if (due[0]) await notify($, `${M.cleanSlackText(due[0].comment) || 'Reply in thread'} (${due[0].epicKey})`)
}

let epicsRunning = false
const epicFailedAt = new Map<string, number>()

async function refreshEpics($: $) {
  if (epicsRunning) return
  epicsRunning = true
  try {
    const now = Date.now()
    const d = await loadData($)
    const keys = [...new Set(d.items.filter((i) => i.doneAt === null && M.isJiraKey(i.epicKey)).map((i) => i.epicKey))].filter(
      (k) => (!d.epics[k] || now - d.epics[k].fetchedAt > EPIC_TTL) && now - (epicFailedAt.get(k) ?? 0) > EPIC_TTL,
    )
    if (!keys.length) return
    let lastError: string | null = null
    const site = d.jiraSite ?? M.parseJiraSite(await mcp($, 'jira', 'getAccessibleAtlassianResources', {}))
    if (!site) throw new Error('The Atlassian connector lists no Jira site')
    const cloudId = new URL(site).host
    const fetched: Data['epics'] = {}
    for (const key of keys) {
      const info = await mcp($, 'jira', 'getJiraIssue', { cloudId, issueIdOrKey: key })
        .then((t) => M.parseJiraIssue(t, now) ?? Promise.reject(new Error(`${key}: no summary in the answer: ${t.slice(0, 120)}`)))
        .catch((error: unknown) => {
          lastError = error instanceof Error ? error.message : String(error)
          return null
        })
      if (info) fetched[key] = info
      else epicFailedAt.set(key, now)
    }
    await mutate($, (x) => ({ ...x, jiraSite: site, epics: { ...x.epics, ...fetched }, jiraError: lastError }))
  } catch (error) {
    // No Atlassian connector: epics stay as keys, and Settings says why.
    const message = error instanceof Error ? error.message : String(error)
    await mutate($, (x) => ({ ...x, jiraError: message })).catch(() => undefined)
  } finally {
    epicsRunning = false
  }
}

// ---- thread check -------------------------------------------------------------------

async function runCheck($: $, manual: boolean) {
  const startedAt = Date.now()
  let claimed = false
  await mutate($, (d) => {
    const running = d.meta.runningSince !== null && startedAt - d.meta.runningSince < RUN_STALE_MS
    if (running || (!manual && !M.checkDue(startedAt, d.settings, d.meta.lastRunAt))) return d
    claimed = true
    return { ...d, meta: { ...d.meta, runningSince: startedAt } }
  })
  if (!claimed) return
  try {
    const d = await loadData($)
    const selfId = d.selfId ?? M.parseSelfId(await mcp($, 'slack', 'slack_read_user_profile', { response_format: 'detailed' }))
    if (!selfId) throw new Error('Could not read your Slack profile, so your own replies cannot be told apart')
    const refs = M.threadsToRead(d.items)
    const reads = await Promise.all(
      refs.map(async (ref) => {
        try {
          const text = await mcp($, 'slack', 'slack_read_thread', {
            channel_id: ref.channelId,
            message_ts: ref.ts,
            ...(ref.oldest ? { oldest: ref.oldest } : {}),
            limit: 1000,
            response_format: 'detailed',
          })
          return { key: M.threadKey(ref), messages: M.parseThreadMessages(M.jsonField(text, 'messages')), error: null }
        } catch (error) {
          return { key: M.threadKey(ref), messages: [], error: error instanceof Error ? error.message : String(error) }
        }
      }),
    )
    const failed = reads.filter((r) => r.error)
    if (refs.length > 0 && failed.length === refs.length) throw new Error(failed[0]?.error ?? 'Slack threads unreadable')
    const threads = new Map(reads.filter((r) => r.messages.length > 0).map((r) => [r.key, r.messages]))
    const emoji = d.settings.inboxEmoji
    const pins = M.parsePinned(
      M.jsonField(
        await mcp($, 'slack', 'slack_search_public_and_private', {
          filters: `hasmy::${emoji}:`,
          keywords: [],
          natural_language_query: '',
          sort: 'timestamp',
          limit: 20,
          include_context: false,
          response_format: 'detailed',
        }),
        'results',
      ),
      Date.now(),
    )
    const grown: FollowUp[] = []
    let fresh: InboxItem[] = []
    await mutate($, (x) => {
      const now = Date.now()
      grown.length = 0
      const items = x.items.map((i) => {
        const ref = i.doneAt === null ? M.parseSlackThread(i.slackUrl) : null
        const messages = ref ? threads.get(M.threadKey(ref)) : undefined
        if (!messages) return i
        const thread = M.nextThreadState(i.thread, messages, selfId, now)
        const next = { ...i, thread }
        if (thread.newCount > (i.thread?.newCount ?? 0)) grown.push(next)
        return next
      })
      const seen = new Set(x.pinsSeen)
      let inbox = x.inbox
      let skipped = x.skipped
      let baseline = x.emojiBaseline
      if (baseline !== emoji) {
        // A reaction used for the first time: what already has it is history, kept aside to bring back.
        for (const p of pins) seen.add(p.id)
        skipped = pins
        baseline = emoji
        fresh = []
      } else {
        fresh = pins.filter((p) => !seen.has(p.id))
        for (const p of fresh) seen.add(p.id)
        inbox = [...inbox, ...fresh]
      }
      return {
        ...x,
        items,
        inbox,
        skipped,
        emojiBaseline: baseline,
        pinsSeen: [...seen].slice(-2000),
        selfId,
        meta: { lastRunAt: startedAt, lastError: failed.length ? `${failed.length} thread(s) unreadable: ${failed[0]?.error}` : null, runningSince: null },
      }
    })
    if (grown.length > 1) await notify($, `${grown.length} follow-up threads have new replies`)
    else if (grown[0]) await notify($, `New replies: ${grown[0].comment || 'thread'} (${grown[0].epicKey})`)
    if (fresh.length > 1) await notify($, `${fresh.length} new in Inbox`)
    else if (fresh[0]) await notify($, `Inbox: ${fresh[0].author}: ${fresh[0].text.slice(0, 80)}`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await mutate($, (x) => ({ ...x, meta: { lastRunAt: startedAt, lastError: message, runningSince: null } }))
  }
}

async function tick($: $) {
  const now = Date.now()
  await update($, nowAtom, () => now)
  // Pick up what another session wrote.
  await serial(async () => {
    const d = await loadData($)
    await update($, dataAtom, () => d)
    showStatus($, d)
  })
  await remind($)
  void refreshEpics($)
  void runCheck($, false)
}

// ---- actions ----------------------------------------------------------------------

async function addFromForm($: $) {
  const v = await read($, viewAtom)
  try {
    const f = M.fields(v.formSlack, v.formEpic, v.formComment)
    const dueAt = v.formDue === undefined ? M.dueFromPreset('tomorrow10', Date.now()) : v.formDue
    await mutate($, (d) => ({
      ...d,
      items: [...d.items, newItem(f, dueAt)],
      // Moving an inbox message through "New epic…": it leaves the inbox.
      inbox: f.slackUrl ? d.inbox.filter((i) => i.permalink !== f.slackUrl) : d.inbox,
    }))
    await setView($, { formOpen: false, formEpic: '', formSlack: '', formComment: '', formDue: undefined, formPick: undefined, error: null, picker: null })
    $.clock.after(1, () => void refreshEpics($))
  } catch (error) {
    await setView($, { error: error instanceof Error ? error.message : String(error) })
  }
}

async function acceptInbox($: $, id: string, epic: string, dueAt: number | null) {
  try {
    await mutate($, (d) => {
      const pinned = d.inbox.find((i) => i.id === id)
      if (!pinned) throw new Error('That message is not in the inbox any more')
      const f = M.fields(pinned.permalink, epic, (pinned.title ?? pinned.text).slice(0, 200))
      return { ...d, items: [...d.items, newItem(f, dueAt)], inbox: d.inbox.filter((i) => i.id !== id) }
    })
    await setView($, { inboxMove: null, picker: null, error: null })
    $.clock.after(1, () => void refreshEpics($))
  } catch (error) {
    await setView($, { error: error instanceof Error ? error.message : String(error) })
  }
}

async function applyDue($: $, target: DueTarget, at: number | null, pick: string) {
  if (target.kind === 'form') return setView($, { formDue: at, formPick: pick })
  if (target.kind === 'inbox') return acceptInbox($, target.id, target.epic, at)
  await changeItem($, target.id, (i) => ({ ...i, dueAt: at, notifiedAt: null }))
  await setView($, { picker: null })
}

async function markSeen($: $, id: string) {
  await changeItem($, id, (i) => (i.thread ? { ...i, thread: { ...i.thread, seenTs: i.thread.lastTs, newCount: 0 } } : i))
}

const REPHRASE =
  'You shorten Slack messages into to-do titles. Reply with only a JSON array of 3 different titles, ' +
  'each at most 40 characters, in the language of the message, keeping names and the actual ask. No other text.'

async function suggestTitles($: $, id: string) {
  const d = await loadData($)
  const pinned = d.inbox.find((i) => i.id === id)
  if (!pinned || pinned.suggestions?.length) return
  await setView($, { suggesting: id })
  try {
    const r = await $.model.complete({ model: 'claude-sonnet-5-5', system: REPHRASE, prompt: pinned.text, maxTokens: 300 })
    let list: string[] = []
    if (r.isAnswered) {
      try {
        const json = /\[[\s\S]*\]/.exec(r.text)?.[0]
        const parsed: unknown = json ? JSON.parse(json) : []
        if (Array.isArray(parsed)) list = parsed.filter((s): s is string => typeof s === 'string' && s.trim() !== '').map((s) => s.trim().slice(0, 80)).slice(0, 3)
      } catch {
        list = []
      }
    }
    if (!list.length) $.ui.toast('Claude did not suggest anything; write your own with ✎')
    else await mutate($, (x) => ({ ...x, inbox: x.inbox.map((i) => (i.id === id ? { ...i, suggestions: list } : i)) }))
  } finally {
    await setView($, { suggesting: null })
  }
}

// ---- the mod ----------------------------------------------------------------------------

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'followups', description: 'Open the Slack follow-ups pane' })
    await $.tool.register({
      name: 'followup_add',
      description:
        "Adds a Slack follow-up to the person's Slack Follow-ups pane. epic: a Jira key (PROJ-123), a Jira link, or a short label. " +
        "slack_url: optional Slack message/thread link. comment: what to do. due: 'YYYY-MM-DD HH:MM', 'DD.MM HH:MM', '2h', 'tomorrow10', '3d' or 'watch' (no reminder); default tomorrow 10:00.",
      inputSchema: {
        type: 'object',
        properties: {
          epic: { type: 'string' },
          slack_url: { type: 'string' },
          comment: { type: 'string' },
          due: { type: 'string' },
        },
        required: ['epic', 'comment'],
      },
    })
    await $.tool.register({
      name: 'followups_diagnose',
      description: 'Checks the Slack and Atlassian connectors the Slack Follow-ups pane uses and reports what each answered.',
      inputSchema: { type: 'object', properties: {} },
    })
    await $.tool.register({
      name: 'followups_list',
      description: "Lists the person's open Slack follow-ups (epic, comment, due time, new replies, link) and the inbox.",
      inputSchema: { type: 'object', properties: {} },
    })
    const d = await mutate($, (x) => {
      const items = M.pruneClosed(x.items, Date.now())
      return items.length === x.items.length ? x : { ...x, items }
    })
    showStatus($, d)
    await update($, nowAtom, () => Date.now())
    $.clock.every(60_000, () => void tick($).catch(() => undefined))
    void tick($).catch(() => undefined)
    void $.ui.open({ id: PANE, title: TITLE })
    return next(e)
  })

  on('command.run', { command: 'followups' }, async ($) => {
    await $.ui.open({ id: PANE, title: TITLE })
    return { text: 'Slack follow-ups pane opened.' }
  })

  // @ts-ignore TS2589: the session's typed tool catalogue (every connected MCP tool) is too deep for tool.run's matcher
  on('tool.run', { tool: TOOL_ADD }, async ($, e): Promise<ToolCallResult> => {
    const input = e as unknown as { epic?: string; slack_url?: string; comment?: string; due?: string }
    try {
      const f = M.fields(input.slack_url ?? '', input.epic ?? '', input.comment ?? '')
      const now = Date.now()
      const due = (input.due ?? '').trim()
      const dueAt =
        due === 'watch' ? null : due === '2h' || due === 'tomorrow10' || due === '3d' ? M.dueFromPreset(due, now) : due ? M.parseCustomDue(due, now) : M.dueFromPreset('tomorrow10', now)
      if (due && due !== 'watch' && dueAt === null) return { deny: `Cannot read due time "${due}"; use YYYY-MM-DD HH:MM in the future, 2h, tomorrow10, 3d or watch` }
      const item = newItem(f, dueAt)
      await mutate($, (d) => ({ ...d, items: [...d.items, item] }))
      $.clock.after(1, () => void refreshEpics($))
      return { result: `Added to ${item.epicKey}: "${item.comment}", ${dueAt === null ? 'watched (no reminder)' : `due ${new Date(dueAt).toString()}`}.` }
    } catch (error) {
      return { deny: error instanceof Error ? error.message : String(error) }
    }
  })

  // @ts-ignore TS2589: the session's typed tool catalogue (every connected MCP tool) is too deep for tool.run's matcher
  on('tool.run', { tool: TOOL_DIAGNOSE }, async ($): Promise<ToolCallResult> => ({ result: await diagnose($) }))

  // @ts-ignore TS2589: the session's typed tool catalogue (every connected MCP tool) is too deep for tool.run's matcher
  on('tool.run', { tool: TOOL_LIST }, async ($): Promise<ToolCallResult> => {
    const d = await loadData($)
    const now = Date.now()
    const lines = M.groupByEpic(d.items).flatMap((g) => [
      `${g.epicKey}${d.epics[g.epicKey]?.summary ? ` — ${d.epics[g.epicKey]?.summary}` : ''}`,
      ...g.items.map(
        (i) =>
          `  - ${i.comment || '(no comment)'} | ${i.dueAt === null ? 'watched' : `${i.dueAt <= now ? 'overdue ' : 'in '}${M.formatDue(i.dueAt, now)}`}` +
          `${i.thread?.newCount ? ` | ${i.thread.newCount} new replies` : ''}${i.slackUrl ? ` | ${i.slackUrl}` : ''}`,
      ),
    ])
    const inbox = d.inbox.map((i) => `  - ${i.author}: ${i.title ?? i.text} | ${i.permalink}`)
    return { result: [lines.length ? lines.join('\n') : 'No open follow-ups.', inbox.length ? `Inbox:\n${inbox.join('\n')}` : ''].filter(Boolean).join('\n\n') }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input, Link } = $.ui.resolve(e)
    // Badges are filled and outlined boxes where the surface draws them as such; the terminal's border would add rows.
    const boxed = e.surface !== 'terminal' && e.surface !== 'vscode'
    const d = await read($, dataAtom)
    const v = await read($, viewAtom)
    const now = (await read($, nowAtom)) || Date.now()
    const err = (message: string) => setView($, { error: message })

    const calendar = (target: DueTarget, keyBase: string, pick: string | undefined) => {
      const offset = v.calOffset ?? 0
      const today = new Date(now)
      const first = new Date(today.getFullYear(), today.getMonth() + offset, 1)
      const [y, mo] = [first.getFullYear(), first.getMonth()]
      const todayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()
      const cell = (k: string, child: JSX.Element) => (
        <Box key={k} width={4} justifyContent="center">
          {child}
        </Box>
      )
      return (
        <Box flexDirection="column" borderStyle="round" paddingX={1} alignSelf="flex-start">
          <Box flexDirection="row" columnGap={1} alignItems="center">
            <Button key={`${keyBase}-prev`} plain label="‹" onPress={() => setView($, { calOffset: Math.max(0, offset - 1) })} />
            <Box width={20} justifyContent="center">
              <Text bold>
                {M.MONTHS[mo]} {y}
              </Text>
            </Box>
            <Button key={`${keyBase}-next`} plain label="›" onPress={() => setView($, { calOffset: Math.min(24, offset + 1) })} />
          </Box>
          <Box flexDirection="row">{['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'].map((n) => cell(`${keyBase}-h-${n}`, <Text dimColor>{n}</Text>))}</Box>
          {M.calendarWeeks(y, mo).map((week, w) => (
            <Box key={`${keyBase}-w-${y}-${mo}-${w}`} flexDirection="row">
              {week.map((day, c) => {
                const k = `${keyBase}-c-${y}-${mo}-${w}-${c}`
                if (day === null) return cell(k, <Text> </Text>)
                const start = new Date(y, mo, day).getTime()
                if (start < todayStart) return cell(k, <Text dimColor>{String(day)}</Text>)
                const isToday = start === todayStart
                const dayKey = `day:${y}-${mo}-${day}`
                return cell(
                  k,
                  <Button
                    key={`${keyBase}-day-${y}-${mo}-${day}`}
                    plain
                    onPress={() => applyDue($, target, Math.max(M.dayAt10(y, mo, day), Date.now() + 60e3), dayKey)}
                  >
                    {pick === dayKey ? (
                      <Text inverse bold>{` ${day} `}</Text>
                    ) : isToday ? (
                      <Text color="claude" bold>{String(day)}</Text>
                    ) : (
                      String(day)
                    )}
                  </Button>,
                )
              })}
            </Box>
          ))}
        </Box>
      )
    }
    const picker = (target: DueTarget, keyBase: string, pick: string | undefined) => (
      <Box flexDirection="column" paddingLeft={2} rowGap="xs">
        <Box flexDirection="row" columnGap={1}>
          {M.PRESETS.filter((p) => p.id !== '2h').map((p) => (
            <Button
              key={`${keyBase}-p-${p.id}`}
              label={p.id === 'tomorrow10' ? 'tomorrow' : p.label}
              {...(pick === p.id ? { variant: 'primary' as const } : {})}
              onPress={() => applyDue($, target, M.dueFromPreset(p.id, Date.now()), p.id)}
            />
          ))}
          <Button key={`${keyBase}-watch`} label="👀 watch" {...(pick === 'watch' ? { variant: 'primary' as const } : {})} onPress={() => applyDue($, target, null, 'watch')} />
        </Box>
        {calendar(target, keyBase, pick)}
      </Box>
    )
    const pickerOpen = (t: DueTarget) =>
      v.picker !== null && v.picker.kind === t.kind && (t.kind === 'form' || (v.picker as { id: string }).id === (t as { id: string }).id)

    // ---- add form
    const form = v.formOpen ? (
      <Box flexDirection="column" borderStyle="round" paddingX={1}>
        <Input key="f-epic" label="Epic" placeholder="PROJ-123, a Jira link, or a label" value={v.formEpic} onInput={(t) => setView($, { formEpic: t })} onSubmit={(t) => setView($, { formEpic: t })} />
        <Input key="f-slack" label="Slack thread" placeholder="link (optional)" value={v.formSlack} onInput={(t) => setView($, { formSlack: t })} onSubmit={(t) => setView($, { formSlack: t })} />
        <Input
          key="f-comment"
          label="Comment"
          placeholder="what to do"
          value={v.formComment}
          onInput={(t) => setView($, { formComment: t })}
          onSubmit={async (t) => {
            await setView($, { formComment: t })
            await addFromForm($)
          }}
        />
        <Box flexDirection="row" columnGap={1}>
          <Text dimColor>Due:</Text>
          <Text>
            {v.formDue === undefined
              ? M.formatWhen(M.dueFromPreset('tomorrow10', now))
              : v.formDue === null
                ? '👀 watch, no reminder'
                : M.formatWhen(v.formDue)}
          </Text>
        </Box>
        {picker({ kind: 'form' }, 'fp', v.formPick ?? (v.formDue === undefined ? 'tomorrow10' : undefined))}
        <Box flexDirection="row" columnGap={1}>
          <Button key="f-add" variant="primary" label="Add" onPress={() => addFromForm($)} />
          <Button key="f-cancel" label="Cancel" onPress={() => setView($, { formOpen: false, error: null, picker: null })} />
        </Box>
      </Box>
    ) : (
      <Button key="add" variant="primary" label="+ Add follow-up" onPress={() => setView($, { formOpen: true, error: null })} />
    )

    // ---- inbox
    const inbox = d.inbox.length ? (
      <Box flexDirection="column">
        <Text bold>📥 Inbox ({d.inbox.length})</Text>
        {d.inbox.map((m) => {
          const guess = M.suggestEpic(m.channelId, d.items)
          const epics = [...new Set(d.items.filter((i) => i.doneAt === null).map((i) => i.epicKey))]
          return (
            <Box key={`ib-${m.id}`} flexDirection="column" paddingLeft={1}>
              <Button key={`i-${m.id}`} plain onPress={() => $.clock.after(1, () => void suggestTitles($, m.id).catch(() => undefined))}>
                <Text dimColor>{m.author}: </Text>
                <Text wrap="truncate-end">{m.title ?? m.text}</Text>
                {v.suggesting === m.id ? <Text dimColor> …thinking</Text> : ''}
              </Button>
              {m.suggestions?.length ? (
                <Box flexDirection="column" paddingLeft={2}>
                  {m.suggestions.map((s, k) => (
                    <Button key={`is-${m.id}-${k}`} plain onPress={() => mutate($, (x) => ({ ...x, inbox: x.inbox.map((i) => (i.id === m.id ? { ...i, title: s } : i)) }))}>
                      {m.title === s ? '● ' : '○ '}
                      {s}
                    </Button>
                  ))}
                </Box>
              ) : null}
              {v.inboxEdit?.id === m.id && (
                <Input
                  key={`ie-${m.id}`}
                  label="Title"
                  value={v.inboxEdit.text}
                  autoFocus
                  onSubmit={async (t) => {
                    await mutate($, (x) => ({ ...x, inbox: x.inbox.map((i) => (i.id === m.id ? { ...i, title: t.trim().slice(0, 80) || undefined } : i)) }))
                    await setView($, { inboxEdit: null })
                  }}
                />
              )}
              <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
                {guess && <Button key={`ig-${m.id}`} variant="primary" label={`→ ${guess}`} onPress={() => acceptInbox($, m.id, guess, null)} />}
                <Button key={`im-${m.id}`} label="Move to…" onPress={() => setView($, { inboxMove: v.inboxMove === m.id ? null : m.id })} />
                <Button key={`it-${m.id}`} label="✎" onPress={() => setView($, { inboxEdit: { id: m.id, text: m.title ?? '' } })} />
                <Button key={`io-${m.id}`} label="↗" onPress={() => openUrl($, m.permalink)} />
                <Button key={`ix-${m.id}`} label="✕ Dismiss" onPress={() => mutate($, (x) => ({ ...x, inbox: x.inbox.filter((i) => i.id !== m.id) }))} />
              </Box>
              {v.inboxMove === m.id && (
                <Box flexDirection="row" flexWrap="wrap" columnGap={1} paddingLeft={2}>
                  {epics.map((ep) => (
                    <Button key={`imv-${m.id}-${ep}`} label={ep} onPress={() => acceptInbox($, m.id, ep, null)} />
                  ))}
                  <Button
                    key={`imn-${m.id}`}
                    label="New epic…"
                    onPress={() =>
                      setView($, { formOpen: true, formEpic: '', formSlack: m.permalink, formComment: (m.title ?? m.text).slice(0, 200), inboxMove: null, error: null })
                    }
                  />
                </Box>
              )}
            </Box>
          )
        })}
      </Box>
    ) : null

    // ---- one follow-up row
    const row = (i: FollowUp) => {
      const late = i.dueAt !== null && i.dueAt <= now
      const fresh = i.thread?.newCount ?? 0
      const editing = v.editing?.id === i.id ? v.editing : null
      return (
        <Box key={`r-${i.id}`} flexDirection="column" paddingLeft={2}>
          <Box
            key={`rl-${i.id}`}
            flexDirection="row"
            columnGap={1}
            paddingY="xs"
            paddingX="xs"
            {...(fresh > 0 ? { backgroundColor: UNREAD_BG } : {})}
            hover={{ backgroundColor: fresh > 0 ? UNREAD_HOVER_BG : HOVER_BG }}
          >
            <Box flexGrow={1} flexShrink={1} minWidth={0}>
              <Button
                key={`t-${i.id}`}
                plain
                onPress={async () => {
                  if (!i.slackUrl) return setView($, { editing: { id: i.id, mode: 'comment', text: i.comment } })
                  await markSeen($, i.id)
                  await openUrl($, i.slackUrl)
                }}
              >
                <Text {...(fresh > 0 ? { bold: true, weight: "bold" as const } : {})} wrap="truncate-end">
                  {i.comment || (i.slackUrl ? 'Slack thread' : '(no comment)')}
                </Text>
              </Button>
            </Box>
            <Box flexShrink={0}>
              <Button key={`d-${i.id}`} plain onPress={() => setView($, { picker: pickerOpen({ kind: 'item', id: i.id }) ? null : { kind: 'item', id: i.id } })}>
                {i.dueAt === null ? (
                  <Text>👀</Text>
                ) : late ? (
                  boxed ? (
                    <Text color={OVERDUE_TEXT} backgroundColor={OVERDUE_TINT}>{` ${M.formatDue(i.dueAt, now)} `}</Text>
                  ) : (
                    <Text color="error">{M.formatDue(i.dueAt, now)}</Text>
                  )
                ) : (
                  <Text dimColor>{M.formatDue(i.dueAt, now)}</Text>
                )}
              </Button>
            </Box>
            <Button key={`x-${i.id}`} plain label="✓" onPress={() => changeItem($, i.id, (x) => ({ ...x, doneAt: Date.now() }))} />
            <Button key={`m-${i.id}`} plain label="⋮" onPress={() => setView($, { menuFor: v.menuFor === i.id ? null : i.id })} />
          </Box>
          {pickerOpen({ kind: 'item', id: i.id }) && picker({ kind: 'item', id: i.id }, `ip-${i.id}`, i.dueAt === null ? 'watch' : M.dayPick(i.dueAt))}
          {v.menuFor === i.id && !editing && (
            <Box flexDirection="row" columnGap={1} paddingLeft={2}>
              <Button key={`me-${i.id}`} label="Edit" onPress={() => setView($, { editing: { id: i.id, mode: 'comment', text: i.comment }, menuFor: null })} />
              <Button key={`mm-${i.id}`} label="Move to epic" onPress={() => setView($, { editing: { id: i.id, mode: 'epic', text: i.epicKey }, menuFor: null })} />
              {fresh > 0 && <Button key={`ms-${i.id}`} label="Mark seen" onPress={() => markSeen($, i.id)} />}
            </Box>
          )}
          {editing && (
            <Box flexDirection="row" columnGap={1} paddingLeft={2}>
              <Input
                key={`e-${i.id}-${editing.mode}`}
                label={editing.mode === 'comment' ? 'Comment' : 'Epic'}
                value={editing.text}
                autoFocus
                submitLabel="✓"
                onSubmit={async (t) => {
                  try {
                    const f = M.fields(i.slackUrl, editing.mode === 'epic' ? t : i.epicKey, editing.mode === 'comment' ? t : i.comment)
                    await changeItem($, i.id, (x) => ({ ...x, ...f }))
                    await setView($, { editing: null, error: null })
                    $.clock.after(1, () => void refreshEpics($))
                  } catch (error) {
                    await err(error instanceof Error ? error.message : String(error))
                  }
                }}
              />
              <Button key={`ec-${i.id}`} plain label="✕" onPress={() => setView($, { editing: null })} />
            </Box>
          )}
        </Box>
      )
    }

    // ---- epics
    const groups = M.groupByEpic(d.items)
    const epicList = groups.map((g) => {
      const collapsed = v.collapsed.includes(g.epicKey)
      const late = M.overdue(g.items, now).length
      const hasNew = g.items.some((i) => (i.thread?.newCount ?? 0) > 0)
      const url = M.jiraUrl(d.jiraSite, g.epicKey)
      const info = d.epics[g.epicKey]
      return (
        <Box key={`g-${g.epicKey}`} flexDirection="column">
          <Box flexDirection="row" columnGap={1} paddingY="xs">
            <Button
              key={`gc-${g.epicKey}`}
              plain
              label={collapsed ? '▸' : '▾'}
              onPress={() => setView($, (x) => ({ collapsed: collapsed ? x.collapsed.filter((k) => k !== g.epicKey) : [...x.collapsed, g.epicKey] }))}
            />
            <Box flexGrow={1} flexShrink={1} minWidth={0}>
              <Text bold wrap="truncate-end">
                {info?.summary || g.epicKey}
              </Text>
            </Box>
            {url ? (
              <Box flexShrink={0}>
                <Link href={url} label={g.epicKey} />
              </Box>
            ) : info?.summary ? (
              <Box flexShrink={0}>
                <Text dimColor>{g.epicKey}</Text>
              </Box>
            ) : null}
            {late > 0 &&
              (boxed ? (
                <Box backgroundColor={OVERDUE_FILL} paddingX="xs" flexShrink={0}>
                  <Text color="#ffffff" weight="medium">
                    {collapsed ? String(late) : `${late} overdue`}
                  </Text>
                </Box>
              ) : (
                <Text color="error">{collapsed ? String(late) : `${late} overdue`}</Text>
              ))}
            {collapsed && hasNew && <Text color="claude">●</Text>}
            <Box flexShrink={0} paddingX="xs">
              <Button key={`ga-${g.epicKey}`} plain onPress={() => setView($, { formOpen: true, formEpic: g.epicKey, formSlack: '', formComment: '', error: null })}>
                <Text size="heading" weight="regular">
                  +
                </Text>
              </Button>
            </Box>
          </Box>
          {!collapsed && g.items.map(row)}
        </Box>
      )
    })

    /** A collapsible section header: a larger title, tinted only under the pointer. */
    const section = (key: string, title: string, open: boolean, toggle: () => unknown, subtitle?: string) => (
      <Box key={`sec-${key}`} flexDirection="column" paddingY="sm" hover={{ backgroundColor: HOVER_BG }}>
        <Button key={key} plain onPress={toggle}>
          <Text size="heading">
            {open ? '▾' : '▸'} {title}
          </Text>
        </Button>
        {subtitle ? <Text dimColor>{subtitle}</Text> : null}
      </Box>
    )

    // ---- closed
    const closed = d.items.filter((i) => i.doneAt !== null).sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0))
    const closedList = closed.length ? (
      <Box flexDirection="column">
        {section('closed', `Closed (${closed.length})`, v.showClosed, () => setView($, { showClosed: !v.showClosed }))}
        {v.showClosed &&
          [...new Set(closed.map((i) => i.epicKey))].map((epic) => (
            <Box key={`clg-${epic}`} flexDirection="column" paddingLeft={2}>
              <Box flexDirection="row" columnGap={1} paddingY="xs">
                <Box flexGrow={1} flexShrink={1} minWidth={0}>
                  <Text bold dimColor wrap="truncate-end">
                    {d.epics[epic]?.summary || epic}
                  </Text>
                </Box>
                {d.epics[epic]?.summary ? <Text dimColor>{epic}</Text> : null}
              </Box>
              {closed
                .filter((i) => i.epicKey === epic)
                .map((i) => (
                  <Box key={`cl-${i.id}`} flexDirection="row" columnGap={1} paddingLeft={2} paddingY="xs">
                    <Box flexGrow={1} flexShrink={1} minWidth={0}>
                      <Text dimColor strikethrough wrap="truncate-end">
                        {i.comment || 'Slack thread'}
                      </Text>
                    </Box>
                    <Button key={`ro-${i.id}`} plain label="↺" onPress={() => changeItem($, i.id, (x) => ({ ...x, doneAt: null, notifiedAt: null }))} />
                  </Box>
                ))}
            </Box>
          ))}
      </Box>
    ) : null

    // ---- settings
    const s = d.settings
    const running = d.meta.runningSince !== null && now - d.meta.runningSince < RUN_STALE_MS
    const saveSettings = (patch: Partial<Data['settings']>) => mutate($, (x) => ({ ...x, settings: { ...x.settings, ...patch } }))
    const settings = (
      <Box flexDirection="column">
        {section(
          'settings',
          'Settings',
          v.showSettings,
          () => setView($, { showSettings: !v.showSettings }),
          `${s.checkEnabled ? `Threads every ${s.minutes} min` : 'Thread check off'} · Jira ${d.jiraSite ? 'connected' : 'not connected'}`,
        )}
        {v.showSettings && (
          <Box flexDirection="column" paddingLeft={2} paddingTop="sm" rowGap="sm">
            <Text bold>Thread check</Text>
            <Box flexDirection="row" columnGap={1} flexWrap="wrap">
              <Button key="s-on" label={s.checkEnabled ? 'On' : 'Off'} onPress={() => saveSettings({ checkEnabled: !s.checkEnabled })} />
              <Button key="s-now" variant="primary" label={running ? 'Checking…' : 'Check now'} onPress={() => $.clock.after(1, () => void runCheck($, true))} />
            </Box>
            <Input
              key="s-min"
              label="Every (minutes, 5–240)"
              value={String(s.minutes)}
              onSubmit={(t) => {
                const n = Number(t)
                return Number.isInteger(n) && n >= 5 && n <= 240 ? saveSettings({ minutes: n }) : err('Interval must be 5–240 minutes')
              }}
            />
            <Input
              key="s-hours"
              label="Hours, Mon–Fri (from-to)"
              value={`${s.fromHour}-${s.toHour}`}
              onSubmit={(t) => {
                const m = /^(\d{1,2})\s*-\s*(\d{1,2})$/.exec(t.trim())
                const [a, b] = m ? [Number(m[1]), Number(m[2])] : [NaN, NaN]
                return a >= 0 && b <= 24 && a < b ? saveSettings({ fromHour: a, toHour: b }) : err('Hours like 10-18')
              }}
            />
            <Text dimColor>
              {d.meta.lastRunAt ? `Last check ${M.formatAgo(d.meta.lastRunAt, now)}` : 'Not checked yet'}
              {found.slack ? ` · ${found.slack}` : ''}
            </Text>
            {d.meta.lastError && <Text color="error">{d.meta.lastError}</Text>}
            <Box marginTop="sm">
              <Text bold>Inbox</Text>
            </Box>
            <Input
              key="s-emoji"
              label="Reaction"
              value={s.inboxEmoji}
              onSubmit={(t) => {
                const name = M.normalizeEmoji(t)
                return name ? saveSettings({ inboxEmoji: name }) : err('Use an emoji name like eyes or pushpin')
              }}
            />
            {d.skipped.length > 0 && <Text dimColor>{d.skipped.length} messages already had :{d.emojiBaseline ?? s.inboxEmoji}:</Text>}
            {d.skipped.slice(0, 20).map((m) => (
              <Box key={`sk-${m.id}`} flexDirection="row" columnGap={1}>
                <Box flexGrow={1}>
                  <Text dimColor wrap="truncate">
                    {m.author}: {m.text}
                  </Text>
                </Box>
                <Button
                  key={`skb-${m.id}`}
                  plain
                  label="Bring back"
                  onPress={() => mutate($, (x) => ({ ...x, skipped: x.skipped.filter((k) => k.id !== m.id), inbox: [...x.inbox, { ...m, addedAt: Date.now() }] }))}
                />
              </Box>
            ))}
            <Box marginTop="sm">
              <Text bold>Jira</Text>
            </Box>
            <Text dimColor>{d.jiraSite ? `${d.jiraSite} via ${found.jira ?? 'the Atlassian connector'}` : 'Found through the Atlassian connector once a Jira key is used'}</Text>
            {d.jiraError && <Text color="error">{d.jiraError}</Text>}
          </Box>
        )}
      </Box>
    )

    return (
      <Box flexDirection="column" rowGap={1}>
        {form}
        {v.error && (
          <Box flexDirection="row" columnGap={1}>
            <Text color="error">{v.error}</Text>
            <Button key="err-x" plain label="✕" onPress={() => setView($, { error: null })} />
          </Box>
        )}
        {inbox}
        {groups.length === 0 && <Text dimColor>No open follow-ups.</Text>}
        {epicList.length > 0 && <Box flexDirection="column">{epicList}</Box>}
        {closedList}
        {settings}
      </Box>
    )
  })
}
