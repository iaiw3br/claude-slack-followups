/** Per follow-up: the newest message, what the person has seen, and how many others wrote since. */
export type ThreadState = { lastTs: string; seenTs: string; newCount: number; checkedAt: number }

export type FollowUp = {
  id: string
  /** '' when the follow-up has no Slack thread. */
  slackUrl: string
  /** A Jira key (`PROJ-123`) or a plain label. */
  epicKey: string
  comment: string
  /** null: watched — no reminder, only new replies in its thread. */
  dueAt: number | null
  createdAt: number
  doneAt: number | null
  notifiedAt: number | null
  thread?: ThreadState
}

export type EpicInfo = { summary: string; status: string; fetchedAt: number }

/** A message the person reacted to with the inbox emoji. `id` is `channel:ts`. */
export type InboxItem = {
  id: string
  channelId: string
  ts: string
  permalink: string
  author: string
  text: string
  addedAt: number
  /** A shorter wording the person picked or wrote. */
  title?: string
  suggestions?: string[]
}

export type Settings = {
  checkEnabled: boolean
  /** 5–240 */
  minutes: number
  fromHour: number
  toHour: number
  inboxEmoji: string
}

export type CheckMeta = {
  lastRunAt: number | null
  lastError: string | null
  /** Set while a check runs (any session); a stale one older than 3 minutes is ignored. */
  runningSince: number | null
}

/** Everything kept across sessions in `$.store` under `data`. */
export type Data = {
  items: FollowUp[]
  epics: Record<string, EpicInfo>
  inbox: InboxItem[]
  skipped: InboxItem[]
  pinsSeen: string[]
  /** The reaction whose existing messages were taken as already seen. */
  emojiBaseline: string | null
  selfId: string | null
  /** `https://<site>.atlassian.net`, found through the Atlassian connector. */
  jiraSite: string | null
  meta: CheckMeta
  /** Why the last Jira lookup failed, for Settings. */
  jiraError?: string | null
  settings: Settings
}

/** Where a due-time picker is open: the add form, a row, or an inbox message being moved. */
export type DueTarget = { kind: 'form' } | { kind: 'item'; id: string } | { kind: 'inbox'; id: string; epic: string }

/** Pane-only state for this session. */
export type View = {
  formOpen: boolean
  formEpic: string
  formSlack: string
  formComment: string
  /** undefined: not chosen yet (defaults to tomorrow 10:00); null: watch. */
  formDue: number | null | undefined
  error: string | null
  picker: DueTarget | null
  pickerText: string
  /** Months from the current one shown in the calendar. */
  calOffset?: number
  /** Which due option the form shows chosen: a preset id, 'watch', or 'day:Y-M-D'. */
  formPick?: string
  menuFor: string | null
  editing: { id: string; mode: 'comment' | 'epic'; text: string } | null
  collapsed: string[]
  showClosed: boolean
  showSettings: boolean
  inboxMove: string | null
  inboxEdit: { id: string; text: string } | null
  suggesting: string | null
  busy: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'slack-followups': {
      data: Shaped<Data>
      view: Shaped<View>
      now: number
    }
  }
}
