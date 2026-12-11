---
title: "Connect ChatGPT & Claude (Remote MCP)"
description: "Reach your PATAPIM terminals from ChatGPT, Claude and other AI apps"
order: 5
---

## Overview

PATAPIM runs a remote [MCP](https://modelcontextprotocol.io) server at:

```
https://patapim.ai/mcp
```

Add that address as a connector in an AI app and it can see the terminals on your own computers, read what your coding agents printed, send them prompts, and start new agents — from wherever you use that app.

It works with any app that supports remote MCP servers with OAuth sign-in, including ChatGPT and Claude.

## What you need

- **PATAPIM 1.5.32 or later**, open and signed in to your PATAPIM account on the computer you want to reach.
- An AI app that lets you add a custom remote MCP server (often called a *connector*).

Nothing else to set up: no tokens to copy, no ports to open.

## Connect ChatGPT

1. Open [chatgpt.com](https://chatgpt.com) in a browser and turn on **Developer mode** (Settings → Apps → Advanced settings).
2. Add a custom MCP server with the address `https://patapim.ai/mcp` and OAuth authentication.
3. ChatGPT sends you to patapim.ai. Sign in with your PATAPIM account, review what the app will be able to do, and choose **Approve**.
4. In a chat, enable the PATAPIM connector and ask something like *"What are my agents working on?"*.

ChatGPT asks you to confirm before it runs a tool that writes to a terminal.

## Connect Claude

1. In Claude, open Settings → Connectors and add a custom connector.
2. Use the address `https://patapim.ai/mcp`.
3. Sign in with your PATAPIM account and choose **Approve**.

## Tools

| Tool | What it does |
|------|-------------|
| `list_computers` | Your computers and whether each one is reachable right now |
| `get_index` | The map of every project, terminal and open task on all your computers, including ones that are asleep or off. Takes a search `query` |
| `get_overview` | Every terminal grouped by project: which agent runs in it, whether it is working, idle, finished or waiting for you, and its last request |
| `list_projects` | The projects registered in PATAPIM |
| `read_terminal` | The recent text on a terminal's screen |
| `wait_for_terminal` | Waits until an agent stops working, then returns its state and screen |
| `send_to_terminal` | Types text into a terminal and presses Enter — a prompt for an agent, or a command in a shell |
| `press_keys` | Presses special keys: pick a menu option, answer a permission prompt, interrupt |
| `start_agent` | Opens a terminal in a project and starts Claude Code, Codex, Gemini or Antigravity, optionally with a first prompt |
| `list_tasks` / `add_task` | Reads and adds items in a project's Tasks panel |

The tool list comes from the PATAPIM app itself, so new tools arrive with app updates. If an AI app does not show a tool listed here, refresh the connector in that app.

## Several computers

Every computer signed in to your account is reachable through the same connector. `get_overview` and `list_projects` answer for all the computers that are online; the other tools take a `computer` argument (a name from `list_computers`) when more than one is online.

`get_index` is the exception: it answers for every computer, online or not, from a snapshot each one publishes every few minutes. Ask *"where is the project about X?"* and the app finds the computer and project, then uses the live tools there. A computer running an older PATAPIM shows as having no index yet.

## Security and control

- **You approve each app.** An app gets access only after you sign in at patapim.ai and approve it. The approval screen shows the address the app returns to, which is what identifies it.
- **Know what you are granting.** Typing into a terminal means running commands on your computer and steering agents that can edit your files. Connect only AI apps you trust with that.
- **Disconnect any time.** Your [account page](https://patapim.ai/account) lists connected AI apps; *Disconnect* revokes one immediately.
- **Per-computer switch.** In PATAPIM → Preferences → Local API, turn off *Allow connected AI apps on this computer* to block all of them on that machine.
- **Projects stay yours to choose.** `start_agent` and the task tools only work in projects you already added to PATAPIM.
- **The index.** While at least one AI app is connected, each computer sends patapim.ai a summary for `get_index`: project names and folder paths, terminal names, the last request given to each agent, and open task titles. It is not sent when no app is connected, turning off the per-computer switch deletes that computer's copy, and a copy that stops being refreshed expires after 15 days.
- **Audit log.** Every tool call is recorded on the computer in `~/.patapim/remote-access.log`.

Requests travel from the AI app to patapim.ai, which checks the app's authorization and forwards the tool call to your computer through its secure tunnel. Each forwarded request is signed with a key that only patapim.ai and that computer hold, is valid for one minute and for that one request. What your terminals print is never stored on patapim.ai; the only thing kept there is the index described above.

## Troubleshooting

| Message | Cause |
|---------|-------|
| *None of the user's computers can be reached* | PATAPIM is closed, the computer is asleep or offline, or it is not signed in |
| *…its PATAPIM is too old for AI app connections* | Update PATAPIM on that computer |
| *AI app connections are turned off…* | Turn the switch back on in Preferences → Local API on that computer |
| The app asks you to connect again | The connection was disconnected from your account page — approve it again |
