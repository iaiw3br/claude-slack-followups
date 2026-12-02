// Pure follow-up logic: parsing, due dates, grouping, Slack and Jira result parsing.
// Ported from the Orca plugin (src/model.ts, src/slackcheck.ts) without the claude-CLI parts.
import type { Data, EpicInfo, FollowUp, InboxItem, Settings, ThreadState } from '../types'

const HOUR = 3600e3
const DAY = 24 * HOUR

export type DuePreset = '2h' | 'tomorrow10' | '3d'
export const PRESETS: readonly { id: DuePreset; label: string }[] = [
  { id: '2h', label: 'in 2h' },
  { id: 'tomorrow10', label: 'tomorrow 10:00' },
  { id: '3d', label: 'in 3 days' },
]

export const DEFAULT_SETTINGS: Settings = { checkEnabled: true, minutes: 15, fromHour: 10, toHour: 18, inboxEmoji: 'eyes' }

export function emptyData(): Data {
  return {
    items: [],
    epics: {},
    inbox: [],
    skipped: [],
    pinsSeen: [],
    emojiBaseline: null,
    selfId: null,
    jiraSite: null,
    meta: { lastRunAt: null, lastError: null, runningSince: null },
    settings: { ...DEFAULT_SETTINGS },
  }
}

/** Whatever was stored, made whole: missing fields take their defaults. */
export function normalizeData(value: unknown): Data {
  const base = emptyData()
  if (!value || typeof value !== 'object') return base
  const v = value as Partial<Data>
  return {
    ...base,
    ...v,
    items: Array.isArray(v.items) ? v.items : [],
    inbox: Array.isArray(v.inbox) ? v.inbox : [],
    skipped: Array.isArray(v.skipped) ? v.skipped : [],
    pinsSeen: Array.isArray(v.pinsSeen) ? v.pinsSeen : [],
    epics: v.epics && typeof v.epics === 'object' ? v.epics : {},
    meta: { ...base.meta, ...(v.meta ?? {}) },
    settings: { ...base.settings, ...(v.settings ?? {}) },
  }
}

const SLACK_THREAD = /^https:\/\/(?:[a-z0-9-]+\.)+slack\.com\/archives\/[A-Z0-9]+\/p\d+(\?.*)?$/i
const EPIC_KEY = /^[A-Z][A-Z0-9_]+-\d+$/

export const isSlackUrl = (text: string) => SLACK_THREAD.test(text.trim())
export const isJiraKey = (epic: string) => EPIC_KEY.test(epic)

export function parseEpicKey(text: string): string | null {
  const trimmed = text.trim()
  const fromUrl = /[?&]selectedIssue=([A-Za-z0-9_]+-\d+)/.exec(trimmed) ?? /\/browse\/([A-Za-z0-9_]+-\d+)/.exec(trimmed)
  const key = (fromUrl?.[1] ?? trimmed).toUpperCase()
  return EPIC_KEY.test(key) ? key : null
}

/** A follow-up's group: a Jira key (from a key or a link), or else a plain label up to 60 characters. */
export function parseEpic(text: string): string | null {
  const key = parseEpicKey(text)
  if (key) return key
  const label = text.trim().replace(/\s+/g, ' ')
  return label && label.length <= 60 ? label : null
}

/** Validates what a person typed; the Slack link is optional. Throws a message for the person. */
export function fields(slackUrl: string, epic: string, comment: string) {
  const url = slackUrl.trim()
  if (url && !isSlackUrl(url)) throw new Error('Invalid Slack thread link')
  const epicKey = parseEpic(epic)
  if (!epicKey) throw new Error('Invalid epic: use a Jira key or link, or a label up to 60 characters')
  return { slackUrl: url, epicKey, comment: comment.trim() }
}

export function dueFromPreset(preset: DuePreset, now: number): number {
  if (preset === '2h') return now + 2 * HOUR
  if (preset === '3d') return now + 3 * DAY
  const d = new Date(now)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 10, 0).getTime()
}

/** Local `YYYY-MM-DD HH:MM`, `DD.MM HH:MM` or `DD.MM` (10:00); null when invalid or not in the future. */
export function parseCustomDue(text: string, now: number): number | null {
  const s = text.trim()
  let y: number, mo: number, d: number, h: number, mi: number
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:\s+(\d{1,2}):(\d{2}))?$/.exec(s)
  const dm = iso ? null : /^(\d{1,2})\.(\d{1,2})(?:\s+(\d{1,2}):(\d{2}))?$/.exec(s)
  if (iso) {
    y = Number(iso[1]); mo = Number(iso[2]); d = Number(iso[3])
    h = iso[4] ? Number(iso[4]) : 10; mi = iso[5] ? Number(iso[5]) : 0
  } else if (dm) {
    d = Number(dm[1]); mo = Number(dm[2])
    h = dm[3] ? Number(dm[3]) : 10; mi = dm[4] ? Number(dm[4]) : 0
    y = new Date(now).getFullYear()
  } else return null
  const date = new Date(y, mo - 1, d, h, mi)
  const rolledOver =
    date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d || date.getHours() !== h || date.getMinutes() !== mi
  if (rolledOver) return null
  const at = date.getTime()
  return at > now ? at : null
}

/** The next `count` days (from tomorrow) at 10:00, for one-press picks in place of a calendar. */
export function nextDays(now: number, count: number): { at: number; label: string }[] {
  const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
  const d = new Date(now)
  return Array.from({ length: count }, (_, i) => {
    const day = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1 + i, 10, 0)
    return { at: day.getTime(), label: `${names[day.getDay()]} ${day.getDate()}` }
  })
}

/** A month as weeks of 7 cells, Monday first; null pads days outside it. `month` is 0-based. */
export function calendarWeeks(year: number, month: number): (number | null)[][] {
  const lead = (new Date(year, month, 1).getDay() + 6) % 7
  const days = new Date(year, month + 1, 0).getDate()
  const cells: (number | null)[] = [...Array<null>(lead).fill(null), ...Array.from({ length: days }, (_, i) => i + 1)]
  while (cells.length % 7) cells.push(null)
  return Array.from({ length: cells.length / 7 }, (_, w) => cells.slice(w * 7, w * 7 + 7))
}

/** Day reminders land at 10:00 local. `month` is 0-based. */
export const dayAt10 = (year: number, month: number, day: number) => new Date(year, month, day, 10, 0).getTime()

/** The calendar cell key of a time: 'day:Y-M-D' (month 0-based). */
export const dayPick = (at: number) => {
  const d = new Date(at)
  return `day:${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
}

/** `Thu 3 Dec, 10:00` */
export function formatWhen(at: number): string {
  const d = new Date(at)
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${days[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]?.slice(0, 3)}, ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

export const overdue = (items: readonly FollowUp[], now: number) =>
  items.filter((i) => i.doneAt === null && i.dueAt !== null && i.dueAt <= now)

const dueOrder = (i: FollowUp) => i.dueAt ?? Number.POSITIVE_INFINITY

export function groupByEpic(items: readonly FollowUp[]): { epicKey: string; items: FollowUp[] }[] {
  const groups = new Map<string, FollowUp[]>()
  for (const i of items) {
    if (i.doneAt !== null) continue
    const list = groups.get(i.epicKey) ?? []
    list.push(i)
    groups.set(i.epicKey, list)
  }
  return [...groups]
    .map(([epicKey, list]) => ({ epicKey, items: list.sort((a, b) => dueOrder(a) - dueOrder(b)) }))
    .sort((a, b) => (a.items[0] ? dueOrder(a.items[0]) : 0) - (b.items[0] ? dueOrder(b.items[0]) : 0))
}

export const pruneClosed = (items: readonly FollowUp[], now: number) =>
  items.filter((i) => i.doneAt === null || i.doneAt >= now - 30 * DAY)

/** `9h`, `3m`, `2d`, `now`; the pane colours the past red. */
export function formatDue(dueAt: number, now: number): string {
  const abs = Math.abs(dueAt - now)
  if (abs < 60e3) return 'now'
  return abs < HOUR ? `${Math.floor(abs / 60e3)}m` : abs < DAY ? `${Math.floor(abs / HOUR)}h` : `${Math.floor(abs / DAY)}d`
}

export function formatAgo(at: number, now: number): string {
  return now - at < 60e3 ? 'just now' : `${formatDue(at, now)} ago`
}

/** Slack's markup made readable: mentions, channels and links become plain words; whitespace collapses. */
export function cleanSlackText(text: string): string {
  return text
    .replace(/^> ?/gm, '')
    .replace(/<@[UW][A-Z0-9]+\|([^>]+)>/g, '@$1')
    .replace(/<@[UW][A-Z0-9]+>/g, '@someone')
    .replace(/<#[CG][A-Z0-9]+\|([^>]*)>/g, '#$1')
    .replace(/<!(here|channel|everyone)[^>]*>/g, '@$1')
    .replace(/<(https?:\/\/[^|>]+)\|([^>]+)>/g, '$2')
    .replace(/<(https?:\/\/[^>]+)>/g, (_, url: string) => {
      try {
        return new URL(url).host
      } catch {
        return url
      }
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim()
}

/** The epic a channel's follow-ups usually went to (closed ones count); a tie goes to the most recent. */
export function suggestEpic(channelId: string, items: readonly FollowUp[]): string | null {
  const tally = new Map<string, { count: number; latest: number }>()
  for (const i of items) {
    if (/\/archives\/([A-Z0-9]+)\//.exec(i.slackUrl)?.[1] !== channelId) continue
    const t = tally.get(i.epicKey) ?? { count: 0, latest: 0 }
    tally.set(i.epicKey, { count: t.count + 1, latest: Math.max(t.latest, i.createdAt) })
  }
  let best: [string, { count: number; latest: number }] | null = null
  for (const entry of tally) {
    if (!best || entry[1].count > best[1].count || (entry[1].count === best[1].count && entry[1].latest > best[1].latest)) best = entry
  }
  return best?.[0] ?? null
}

// ---- Slack ----------------------------------------------------------------

export type ThreadRef = { channelId: string; ts: string; oldest?: string }
export type ThreadMessage = { ts: string; userId: string }
export const threadKey = (ref: ThreadRef) => `${ref.channelId}:${ref.ts}`

export function normalizeEmoji(text: string): string | null {
  const name = text.trim().replace(/^:|:$/g, '').toLowerCase()
  return /^[a-z0-9_+'-]+$/.test(name) ? name : null
}

/** `…/archives/<channel>/p<ts without dot>`; a reply link's `thread_ts` names the parent. */
export function parseSlackThread(url: string): ThreadRef | null {
  const m = /\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})/i.exec(url)
  if (!m?.[1]) return null
  const threadTs = /[?&]thread_ts=(\d+\.\d+)/.exec(url)?.[1]
  return { channelId: m[1], ts: threadTs ?? `${m[2]}.${m[3]}` }
}

/** The connector's JSON text, field `name`; '' when the text is not that JSON. */
export function jsonField(text: string, name: string): string {
  try {
    const value = (JSON.parse(text) as Record<string, unknown>)[name]
    return typeof value === 'string' ? value : ''
  } catch {
    return ''
  }
}

/** Messages of a `response_format=detailed` thread: each `From: … (U…)` then `Message TS: …`. */
export function parseThreadMessages(text: string): ThreadMessage[] {
  const messages: ThreadMessage[] = []
  let author: string | null = null
  for (const line of text.split('\n')) {
    const from = /^From: .*\(([UW][A-Z0-9]+)\)\s*$/.exec(line)
    if (from?.[1]) {
      author = from[1]
      continue
    }
    const ts = /^Message TS: (\d+\.\d+)\s*$/.exec(line)
    if (ts?.[1] && author) {
      messages.push({ ts: ts[1], userId: author })
      author = null
    }
  }
  return messages
}

export const parseSelfId = (text: string) => /User ID: ([UW][A-Z0-9]+)/.exec(text)?.[1] ?? /\b(U[A-Z0-9]{8,})\b/.exec(text)?.[1] ?? null

/** Search results (`detailed`): `### Result N of M` blocks with Channel, From, Message_ts, Permalink, Text. */
export function parsePinned(text: string, now: number): InboxItem[] {
  const pins: InboxItem[] = []
  for (const block of text.split(/^### Result \d+ of \d+\s*$/m).slice(1)) {
    const channelId = /^Channel: .*\(ID: ([CDG][A-Z0-9]+)\)/m.exec(block)?.[1]
    const ts = /^Message_ts: (\d+\.\d+)/m.exec(block)?.[1]
    const permalink = /^Permalink: \[[^\]]*\]\((https:\/\/[^)\s]+)\)/m.exec(block)?.[1]?.replace(/\\\//g, '/')
    if (!channelId || !ts || !permalink) continue
    const author = /^From: (.*?)(?: <[^>]*>)? \(ID:/m.exec(block)?.[1]?.trim() ?? ''
    const body = /^Text: ?([\s\S]*?)(?:^---\s*$|(?![\s\S]))/m.exec(block)?.[1] ?? ''
    pins.push({ id: `${channelId}:${ts}`, channelId, ts, permalink, author, text: cleanSlackText(body).slice(0, 300), addedAt: now })
  }
  return pins
}

const tsNum = (ts: string) => Number(ts)

export function nextThreadState(prev: ThreadState | undefined, messages: ThreadMessage[], selfId: string | null, now: number): ThreadState {
  const lastTs = messages.reduce((a, m) => (tsNum(m.ts) > tsNum(a) ? m.ts : a), messages[0]?.ts ?? prev?.lastTs ?? '0')
  if (!prev) return { lastTs, seenTs: lastTs, newCount: 0, checkedAt: now }
  let seenTs = prev.seenTs
  for (const m of messages) if (m.userId === selfId && tsNum(m.ts) > tsNum(seenTs)) seenTs = m.ts
  const newCount = messages.filter((m) => tsNum(m.ts) > tsNum(seenTs) && m.userId !== selfId).length
  return { lastTs, seenTs, newCount, checkedAt: now }
}

/** One read per thread, from the earliest point any of its follow-ups has seen (all of it if one never checked). */
export function threadsToRead(items: readonly FollowUp[]): ThreadRef[] {
  const groups = new Map<string, { ref: ThreadRef; oldest: string | null }>()
  for (const i of items) {
    if (i.doneAt !== null) continue
    const ref = parseSlackThread(i.slackUrl)
    if (!ref) continue
    const seen = i.thread?.seenTs ?? null
    const group = groups.get(threadKey(ref))
    if (!group) groups.set(threadKey(ref), { ref, oldest: seen })
    else group.oldest = group.oldest === null || seen === null ? null : Number(seen) < Number(group.oldest) ? seen : group.oldest
  }
  return [...groups.values()].map((g) => (g.oldest ? { ...g.ref, oldest: g.oldest } : g.ref))
}

export function inCheckWindow(now: number, fromHour: number, toHour: number): boolean {
  const d = new Date(now)
  const day = d.getDay()
  const hour = d.getHours()
  return day >= 1 && day <= 5 && hour >= fromHour && hour < toHour
}

export function checkDue(now: number, s: Settings, lastRunAt: number | null): boolean {
  if (!s.checkEnabled || !inCheckWindow(now, s.fromHour, s.toHour)) return false
  return lastRunAt === null || now - lastRunAt >= s.minutes * 60e3
}

export const totalNew = (items: readonly FollowUp[]) =>
  items.reduce((n, i) => n + (i.doneAt === null ? (i.thread?.newCount ?? 0) : 0), 0)

// ---- Jira -----------------------------------------------------------------

/** Summary and status from the Atlassian connector's getJiraIssue JSON; null when it is not there. */
export function parseJiraIssue(text: string, now: number): EpicInfo | null {
  try {
    const body = JSON.parse(text) as { issues?: { nodes?: unknown[] }; fields?: unknown }
    const issue = (body.issues?.nodes?.[0] ?? body) as { fields?: { summary?: unknown; status?: { name?: unknown } } }
    const summary = issue.fields?.summary
    const status = issue.fields?.status?.name
    if (typeof summary !== 'string') return null
    return { summary: summary.trim(), status: typeof status === 'string' ? status : '', fetchedAt: now }
  } catch {
    return null
  }
}

/** The first Jira site from getAccessibleAtlassianResources. */
export function parseJiraSite(text: string): string | null {
  try {
    const body = JSON.parse(text) as { data?: { resources?: { url?: unknown; products?: { id?: string }[] }[] } }
    const list = body.data?.resources ?? []
    const site = list.find((r) => r.products?.some((p) => p.id === 'jira')) ?? list[0]
    return typeof site?.url === 'string' ? site.url.replace(/\/$/, '') : null
  } catch {
    return null
  }
}

export const jiraUrl = (site: string | null, key: string) => (site && isJiraKey(key) ? `${site}/browse/${key}` : null)
