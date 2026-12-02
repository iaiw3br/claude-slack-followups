import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import * as M from './model'

const PANE = {
  plugin: 'slack-followups',
  component: 'Pane',
  requestId: 'slack-followups',
  surface: 'desktop',
  props: {
    title: 'Slack Follow-ups',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 60 },
    view: {},
  },
} as const

const ME = 'U0SELF0001'
const PARENT_TS = '1795540395.951859'
const THREAD_URL = 'https://example.slack.com/archives/C0EXAMPLE1/p1795540395951859'

const THREAD = [
  '=== THREAD PARENT MESSAGE ===',
  'From: Alex Doe <alex@example.com> (U0AUTHOR01)',
  'Time: 2026-11-24 19:13:15 EET',
  `Message TS: ${PARENT_TS}`,
  '> parent',
  '',
  '--- Reply 1 of 1 ---',
  'From: Sam Roe <sam@example.com> (U0OTHER001)',
  'Time: 2026-11-24 19:40:12 EET',
  'Message TS: 1795542012.720239',
  '> fyi',
].join('\n')

const SEARCH = [
  '# Search Results for: ',
  '',
  '## Messages (1 results)',
  '### Result 1 of 1',
  'Channel: #team-example (ID: C0EXAMPLE1)',
  'From: Sam Roe <sam@example.com> (ID: U0OTHER001) ',
  'Message_ts: 1795542012.720239',
  'Permalink: [link](https://example.slack.com/archives/C0EXAMPLE1/p1795542012720239?thread_ts=1795540395.951859)',
  'Text: ',
  '> <@U0SELF0001|Me Myself> fyi epic for FF',
  '',
  '---',
].join('\n')

const JIRA_SITES = JSON.stringify({ data: { resources: [{ url: 'https://acme.atlassian.net', products: [{ id: 'jira' }] }] } })
const JIRA_ISSUE = JSON.stringify({ issues: { nodes: [{ key: 'PROJ-1', fields: { summary: 'Onboarding revamp', status: { name: 'Done' } } }] } })

/** The engine beneath the mod: store, clock, registrations, and fake Slack and Atlassian connectors. */
function world(on: On, store: Record<string, unknown> = {}) {
  mock.store(on, store)
  const clock = mock.clock(on, { now: Date.now() })
  const calls: string[] = []
  on('command.register', () => ({ value: { command: 'followups' } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__slack-followups__${e.name}` } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('mcp.call', (_, e) => {
    calls.push(`${e.server}/${e.tool}`)
    const text =
      e.tool === 'slack_read_thread'
        ? JSON.stringify({ messages: THREAD })
        : e.tool === 'slack_search_public_and_private'
          ? JSON.stringify({ results: SEARCH })
          : e.tool === 'slack_read_user_profile'
            ? `User ID: ${ME}`
            : e.tool === 'getAccessibleAtlassianResources'
              ? JIRA_SITES
              : e.tool === 'getJiraIssue'
                ? JIRA_ISSUE
                : ''
    return { value: { content: [{ type: 'text', text }], isError: false } }
  })
  return { clock, calls }
}

test('parsers read what the connectors return', () => {
  expect(M.parseThreadMessages(THREAD)).toEqual([
    { ts: PARENT_TS, userId: 'U0AUTHOR01' },
    { ts: '1795542012.720239', userId: 'U0OTHER001' },
  ])
  const [pin] = M.parsePinned(SEARCH, 1)
  expect(pin?.id).toBe('C0EXAMPLE1:1795542012.720239')
  expect(pin?.permalink).toBe('https://example.slack.com/archives/C0EXAMPLE1/p1795542012720239?thread_ts=1795540395.951859')
  expect(pin?.text).toBe('@Me Myself fyi epic for FF')
  expect(M.parseJiraIssue(JIRA_ISSUE, 5)).toEqual({ summary: 'Onboarding revamp', status: 'Done', fetchedAt: 5 })
  expect(M.parseJiraSite(JIRA_SITES)).toBe('https://acme.atlassian.net')
  expect(M.parseSlackThread(pin!.permalink)).toEqual({ channelId: 'C0EXAMPLE1', ts: PARENT_TS })
  expect(M.parseEpic('https://acme.atlassian.net/browse/proj-12')).toBe('PROJ-12')
  const now = new Date(2026, 11, 2, 12, 0).getTime()
  expect(M.parseCustomDue('05.12 09:30', now)).toBe(new Date(2026, 11, 5, 9, 30).getTime())
  expect(M.parseCustomDue('05.12', now)).toBe(new Date(2026, 11, 5, 10, 0).getTime())
  expect(M.parseCustomDue('01.12 10:00', now)).toBeNull()
})

test('the model adds a follow-up; the pane shows it under its epic with the Jira summary', async ($, on) => {
  const { clock } = world(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const added = await $.tool.call({
    tool: 'mcp__slack-followups__followup_add',
    epic: 'PROJ-1',
    comment: 'Ping Sam about FF',
    slack_url: THREAD_URL,
    due: 'watch',
  } as never)
  expect(String((added as { result?: unknown }).result)).toMatch(/Added to PROJ-1/)
  await clock.advance(10)

  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ text: /Ping Sam about FF/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Onboarding revamp' })).toBeDefined()
  expect(await ui.find({ type: 'Link', text: 'PROJ-1' })).toBeDefined()
  await ui.unmount()
})

test('a check marks a reply from someone else as new and brings a reacted message to the inbox', async ($, on) => {
  const seeded = {
    ...M.emptyData(),
    selfId: ME,
    emojiBaseline: 'eyes',
    items: [
      {
        id: 'a',
        slackUrl: THREAD_URL,
        epicKey: 'Onboarding',
        comment: 'Answer about FF',
        dueAt: null,
        createdAt: 1,
        doneAt: null,
        notifiedAt: null,
        thread: { lastTs: PARENT_TS, seenTs: PARENT_TS, newCount: 0, checkedAt: 1 },
      },
    ],
  }
  const { clock, calls } = world(on, { data: seeded })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'settings' })
  await ui.press({ key: 's-now' })
  await clock.advance(10)

  expect(calls).toContain('claude.ai Slack/slack_read_thread')
  expect((await ui.find({ type: 'Text', text: 'Answer about FF' }))?.props.bold).toBe(true)
  expect(await ui.find({ type: 'Text', text: /Inbox \(1\)/ })).toBeDefined()
  // Seen: opening the row clears the count.
  await ui.press({ key: 'm-a' })
  await ui.press({ key: 'ms-a' })
  expect((await ui.find({ type: 'Text', text: 'Answer about FF' }))?.props.bold).toBeUndefined()

  // The inbox message moves to the epic its channel's follow-ups went to.
  await ui.press({ key: 'ig-C0EXAMPLE1:1795542012.720239' })
  expect(await ui.find({ type: 'Text', text: /📥 Inbox/ })).toBeUndefined()
  expect(await ui.find({ text: /@Me Myself fyi epic for FF/ })).toBeDefined()
  await ui.unmount()
})

test('a due follow-up shows as overdue and the add form refuses a bad epic', async ($, on) => {
  const seeded = {
    ...M.emptyData(),
    items: [{ id: 'b', slackUrl: '', epicKey: 'PROJ-7', comment: 'Late one', dueAt: 1000, createdAt: 1, doneAt: null, notifiedAt: 1, thread: undefined }],
  }
  world(on, { data: JSON.parse(JSON.stringify(seeded)) })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Text', text: '1 overdue' })).toBeDefined()

  await ui.press({ key: 'add' })
  await ui.input({ key: 'f-epic', text: 'x'.repeat(80) })
  await ui.press({ key: 'f-add' })
  expect(await ui.find({ type: 'Text', text: /Invalid epic/ })).toBeDefined()

  await ui.press({ key: 'x-b' })
  expect(await ui.find({ text: /Closed \(1\)/ })).toBeDefined()
  await ui.unmount()
})
