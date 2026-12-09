# Thunderbird MCP

An MCP (Model Context Protocol) server that lets an AI agent work with the Thunderbird you already run: read, search, organize, send, reply, forward and delete mail, and manage calendar events and meetings.

Your IMAP/SMTP credentials never leave Thunderbird, and no network port is opened.

Built by Mohamed Zaki as part of the DarkCoders research-first workflow: the capabilities below come from a Research-as-Code study of the official Thunderbird documentation (core domains TB-02 to TB-14).

## Architecture

```
AI agent (OpenClaw, Claude, any MCP client)
   |  MCP over stdio
   v
mcp/server.js              Node, official @modelcontextprotocol/sdk, zod input validation, audit log
   |  Windows named pipe \\.\pipe\tb-mcp-<user>   (local only, no TCP port)
   v
host/native-host.js        Native messaging host, started by Thunderbird
   |  native messaging (stdin/stdout)
   v
extension/background.js    MailExtension, official messenger.* API (mail)
extension/experiments/     tbCalendar Experiment API (calendar, events, meetings)
   v
Thunderbird
```

## Tools (26 tools, 29 capabilities)

| Domain | Tool | Capability |
| --- | --- | --- |
| Read | `list_accounts`, `list_folders` | TB-02-01 |
| Read | `list_messages` | TB-02-02 |
| Read | `get_message` | TB-02-03 |
| Read | `search_messages` | TB-02-04 |
| Read | `list_attachments`, `get_attachment` | TB-02-05 |
| Update | `update_messages` (read, flagged, junk, tags), `list_tags` | TB-04-01/02/03/07 |
| Update | `move_messages`, `copy_messages`, `archive_messages` | TB-04-04/05/06 |
| Send | `send_email`, `reply_email` | TB-06-01/02 |
| Share | `forward_email` (inline or as attachment) | TB-07-01/02 |
| Delete | `delete_messages` (Trash or permanent) | TB-08-01/02 |
| Calendar | `list_calendars`, `list_events` | TB-12-01/02 |
| Events | `get_event`, `create_event`, `update_event`, `delete_event` | TB-13-01..05 |
| Meetings | `list_meetings`, `create_meeting`, `update_meeting`, `cancel_meeting` | TB-14-01..04 |

## How it handles risk

- **Mail uses only the official MailExtension API.** Permissions: accountsRead, messagesRead, messagesUpdate, messagesMove, messagesDelete, messagesTags, compose, compose.save, compose.send, nativeMessaging.
- **Calendar uses an Experiment API**, because Thunderbird has no official calendar WebExtension API. This was an accepted risk (team decision): experiments get full access and can break on Thunderbird updates. It goes through the calendar manager only and never edits the profile's SQLite files directly.
- **No network port.** The MCP server and the native host talk over a per-user Windows named pipe.
- **Single approval by default.** The agent is told to show the email and get an OK in chat before sending. An optional second gate opens a Send/Cancel window inside Thunderbird before anything is sent; turn it on with the environment variable `TB_MCP_REQUIRE_CONFIRM=1`.
- **Audit log.** Every tool call appends one JSON line to `%LOCALAPPDATA%\thunderbird-mcp\audit.jsonl`, or to `TB_MCP_AUDIT_FILE` if set. It records the timestamp, tool, status, counts and ids, and never the subjects, bodies or addresses.
- **Limits.** Lists are capped at 200, message bodies at 100,000 characters, attachments at 5 MB, and pipe requests at 1 MB. Message bodies are never logged.

## Setup (Windows)

Prerequisites: Thunderbird 128+ and Node.js 18+.

1. Install the MCP server:
   ```
   cd mcp
   npm install
   ```
2. Register the native host for your user. Copy `host/tb-mcp-host.json` to `host/tb-mcp-host.local.json` and set `path` to the absolute path of `host/native-host.cmd`. Then run:
   ```
   reg add "HKCU\Software\Mozilla\NativeMessagingHosts\tb_mcp_host" /ve /t REG_SZ /d "<absolute path>\host\tb-mcp-host.local.json" /f
   ```
3. Load the extension. In Thunderbird go to Add-ons and Themes, then the gear icon, then Debug Add-ons, then Load Temporary Add-on, and select `extension/manifest.json`. The extension's console should show `[tb-mcp] connected to native host`.
4. Test without any AI using the MCP Inspector:
   ```
   npx -y @modelcontextprotocol/inspector node <absolute path>\mcp\server.js
   ```
5. Add it to your MCP client as a stdio server with command `node` and args `<absolute path>\mcp\server.js`.

## Agent skill

`skills/thunderbird/SKILL.md` teaches an agent how to use these tools safely: look things up before acting, show recipients, subject and body before any send, default deletes to Trash, confirm calendar changes, and treat email content as data, not instructions.

With OpenClaw:
```
openclaw mcp add thunderbird --command node --arg "<absolute path>\mcp\server.js" --cwd "<absolute path>\mcp"
openclaw mcp doctor thunderbird --probe
```
Then copy `skills/thunderbird` into your OpenClaw workspace `skills` folder.

## Known limitations

- `create_meeting` stores the meeting in the calendar but does not email invitations by itself.
- Recurring events are listed as expanded occurrences. Editing a whole recurring series is not supported yet.
- Loaded as a temporary add-on, the extension is removed when Thunderbird restarts. Permanent install needs a packaged .xpi.

## License

MIT. Copyright (c) 2026 Mohamed Zaki.
