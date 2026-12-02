# Slack Follow-ups

A Claude Code mod: a pane beside the chat that keeps your Slack thread follow-ups grouped by Jira epic,
reminds you when they fall due, and highlights threads with new replies. A port of the Orca plugin
`orca-slack-followups`.

## What it does

- **Add a follow-up**: `+ Add follow-up`, or `+` beside an epic. The epic is a Jira key (`PROJ-123`), any Jira
  link, or a plain label. The Slack thread link is optional.
- **Due time**: `tomorrow` (10:00), `in 3 days`, `👀 watch` (no reminder, only new replies), or a day in the
  calendar (10:00 that day). Press a row's time to move it; press it again to close the picker.
- **Grouped by epic**: Jira epics show their summary from Jira, with the key as a link. Collapse an epic with
  the arrow; a red badge counts its overdue follow-ups, and an overdue row's time is highlighted red.
- **Per row**: the text opens the Slack thread and marks it seen; ✓ closes the follow-up; ⋮ has **Edit**,
  **Move to epic** and **Mark seen**. Closed ones stay under **Closed**, grouped by epic, for 30 days, and can
  be reopened with ↺.
- **New replies**: every 15 minutes on weekdays, 10:00–18:00, the mod reads the open follow-ups' threads through
  the Slack connector. A thread where someone else wrote since you last looked gets a tinted, bold row, like an
  unread channel in Slack. Your own replies are never counted, and replying marks everything before it as seen.
  No model is involved, so the check costs nothing.
- **Inbox**: put 👀 (`:eyes:`, changeable in **Settings → Inbox**) on any Slack message; the next check lists it
  under **Inbox** with `→ EPIC` (the epic that channel's follow-ups usually went to), `Move to…`, `✎`, `↗` and
  `✕ Dismiss`. Pressing its text asks Claude (Sonnet) for shorter titles. Messages that already had the
  reaction on first use are kept under **Settings → Inbox** to bring back.
- **Reminders**: a toast and a macOS notification when a follow-up falls due; overdue, new-reply and inbox
  counts in the status line.
- **Claude can use it**: tools `followup_add` ("add this thread as a follow-up to PROJ-12 for Friday"),
  `followups_list` ("what's overdue?") and `followups_diagnose` (checks the connectors).
- `/followups` opens the pane.

## Requirements

- The claude.ai **Slack** connector, for thread checks and the inbox.
- The claude.ai **Atlassian** connector, for epic summaries (optional: without it epics show as keys).

Connect them in claude.ai settings or with `/mcp`. If something does not show up, ask Claude to run
`followups_diagnose`; **Settings** in the pane also shows the last check's error.

Data lives in Claude Code's plugin store and is shared by every session. Reminders and checks run while any
Claude Code session is open; anything that fell due meanwhile shows on the next start.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install slack-followups --marketplace iaiw3br/claude-slack-followups
```

From a shell:

```bash
claude plugin install slack-followups --marketplace iaiw3br/claude-slack-followups
```

In the desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, **Add
marketplace** with `iaiw3br/claude-slack-followups`, then **Add plugin**.

The repository is private: installing needs read access to it on GitHub and a git credential for github.com on
your machine (`gh auth login`, then `gh auth setup-git`).

## Development

```bash
claude plugin validate .   # manifest, hooks module, types
claude plugin test .       # parsers, pane, thread check, tools
```

- `hooks/model.ts` — parsing, due dates, grouping, Slack and Jira result parsing.
- `hooks/register.tsx` — storage, reminders, thread check, connectors, tools and the pane.
- `types/index.d.ts` — the stored data and the pane's state.
