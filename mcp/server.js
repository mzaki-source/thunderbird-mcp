#!/usr/bin/env node
"use strict";

// Thunderbird MCP server (v0.2). Exposes Thunderbird mail + calendar as MCP tools.
// Talks to the native messaging host over a per-user Windows named pipe; the host
// talks to the MailExtension inside Thunderbird. No network port is opened.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import net from "node:net";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";

const VERSION = "0.2.0";
const PIPE_NAME = "\\\\.\\pipe\\tb-mcp-" + sanitize(process.env.USERNAME || (os.userInfo() && os.userInfo().username) || "user");
const DEFAULT_TIMEOUT_MS = 30000;
const COMPOSE_TIMEOUT_MS = 6 * 60 * 1000; // the optional send gate can wait up to 5 minutes

// Optional extra gate: set TB_MCP_REQUIRE_CONFIRM=1 to show a Send/Cancel window
// inside Thunderbird before anything is sent. Off by default (team decision).
const REQUIRE_CONFIRM = process.env.TB_MCP_REQUIRE_CONFIRM === "1";

function sanitize(s) {
  return String(s || "user").replace(/[^a-zA-Z0-9_-]/g, "");
}

// ---------- audit log (ids + counts only; never bodies, subjects or addresses) ----------

function auditFilePath() {
  if (process.env.TB_MCP_AUDIT_FILE) return process.env.TB_MCP_AUDIT_FILE;
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  return path.join(base, "thunderbird-mcp", "audit.jsonl");
}

function audit(tool, status, extra) {
  try {
    const file = auditFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const line = Object.assign({ ts: new Date().toISOString(), tool: tool, status: status }, extra || {});
    fs.appendFileSync(file, JSON.stringify(line) + "\n");
  } catch (e) {
    // auditing must never break the tool call
  }
}

function text(obj) {
  return { content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) }] };
}

function idsOf(result) {
  const list = result && Array.isArray(result.messages) ? result.messages : [];
  return list.map(function (m) { return m.message ? m.message.id : m.id; });
}

// ---------- named-pipe client ----------

function callHost(method, params, timeoutMs) {
  const timeout = timeoutMs || DEFAULT_TIMEOUT_MS;
  return new Promise(function (resolve, reject) {
    const socket = net.connect(PIPE_NAME);
    let buf = "";
    let settled = false;
    const done = function (err, val) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err); else resolve(val);
    };
    const timer = setTimeout(function () {
      done(new Error("Timed out waiting for Thunderbird. Is Thunderbird running with the extension enabled?"));
    }, timeout);
    socket.setEncoding("utf8");
    socket.on("connect", function () {
      socket.write(JSON.stringify({ method: method, params: params || {} }) + "\n");
    });
    socket.on("data", function (d) {
      buf += d;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      let parsed;
      try { parsed = JSON.parse(buf.slice(0, nl)); } catch (e) {
        done(new Error("Malformed response from native host"));
        return;
      }
      if (parsed.error) done(new Error(parsed.error.message || "Native host error"));
      else done(null, parsed.result);
    });
    socket.on("error", function (e) {
      done(new Error("Cannot reach the Thunderbird native host: " + e.message));
    });
  });
}

// ---------- tool registration helper ----------

const server = new McpServer({ name: "thunderbird-mcp", version: VERSION });

// Register a tool that forwards to a host method. `summarize(result, args)`
// returns the audit fields (never content).
function tool(name, description, schema, method, opts) {
  const o = opts || {};
  server.tool(name, description, schema, async function (args) {
    try {
      const params = o.mapArgs ? o.mapArgs(args) : args;
      const result = await callHost(method, params, o.timeoutMs);
      audit(name, "ok", o.summarize ? o.summarize(result, args) : {});
      return text(o.label ? o.label(result) + "\n" + JSON.stringify(result, null, 2) : result);
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      audit(name, "error", { error: msg });
      return { content: [{ type: "text", text: "Error: " + msg }], isError: true };
    }
  });
}

const messageId = z.string().min(1).refine(function (s) { const n = Number(s); return Number.isInteger(n) && n > 0; }, { message: "messageId must be a positive integer" });
const messageIds = z.array(messageId).min(1).max(200);
const emails = z.array(z.string().min(3).max(320)).max(100);
const limit = z.number().int().min(1).max(200).optional();
const isoDate = z.string().min(4).max(64);
const sendMode = z.enum(["send", "draft"]).optional();
const countOf = function (r) { return { count: Array.isArray(r) ? r.length : (r && r.returned) || 0 }; };
const sendLabel = function (r) {
  return ({ sent: "SENT", draft: "SAVED AS DRAFT (not sent)", cancelled_by_user: "CANCELLED BY USER (kept as draft)", timeout: "TIMED OUT (kept as draft)" })[r.mode] || String(r.mode);
};
const withGate = function (a) { return Object.assign({}, a, { requireConfirm: REQUIRE_CONFIRM }); };
const sendTimeout = REQUIRE_CONFIRM ? COMPOSE_TIMEOUT_MS : DEFAULT_TIMEOUT_MS;

// ---------- TB-02 Read ----------

tool("list_accounts", "[TB-02-01] List mail accounts in Thunderbird and their identities (ids you can use as identityId).", {}, "listAccounts", { summarize: countOf });

tool("list_folders", "[TB-02-01] List mail folders with ids and paths. Optionally restrict to one account.", {
  accountId: z.string().optional(),
}, "listFolders", { summarize: countOf });

tool("list_messages", "[TB-02-02] List messages in a folder (capped). Returns message ids for the other tools.", {
  folderId: z.string().min(1),
  limit: limit,
}, "listMessages", { summarize: function (r) { return { count: r.returned, messageIds: idsOf(r) }; } });

tool("get_message", "[TB-02-03] Read one message: headers plus plain-text body (capped at 100,000 characters).", {
  messageId: messageId,
}, "getMessage", { summarize: function (r) { return { messageIds: [r.message && r.message.id] }; } });

tool("search_messages", "[TB-02-04] Search messages by text, subject, sender, recipient, unread/flagged state, date range or folder.", {
  text: z.string().optional(),
  subject: z.string().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  unread: z.boolean().optional(),
  flagged: z.boolean().optional(),
  fromDate: isoDate.optional(),
  toDate: isoDate.optional(),
  folderId: z.string().optional(),
  limit: limit,
}, "searchMessages", { summarize: function (r) { return { count: r.returned, messageIds: idsOf(r) }; } });

tool("list_attachments", "[TB-02-05] List the attachments of a message (partName, name, type, size).", {
  messageId: messageId,
}, "listAttachments", { summarize: function (r, a) { return { messageIds: [a.messageId], count: Array.isArray(r) ? r.length : 0 }; } });

tool("get_attachment", "[TB-02-05] Download one attachment (max 5 MB). Text files come back as UTF-8, others as base64.", {
  messageId: messageId,
  partName: z.string().min(1),
}, "getAttachment", { summarize: function (r, a) { return { messageIds: [a.messageId], size: r.size }; } });

// ---------- TB-04 Update ----------

tool("update_messages", "[TB-04-01/02/03/07] Mark messages read/unread, flagged/unflagged, junk/not junk, or set their tags.", {
  messageIds: messageIds,
  read: z.boolean().optional(),
  flagged: z.boolean().optional(),
  junk: z.boolean().optional(),
  tags: z.array(z.string()).optional(),
}, "updateMessages", { summarize: function (r, a) { return { messageIds: a.messageIds, changes: r.changes }; } });

tool("list_tags", "[TB-04-03] List the tags defined in Thunderbird (keys to use with update_messages).", {}, "listTags", { summarize: countOf });

tool("move_messages", "[TB-04-04] Move messages to another folder.", {
  messageIds: messageIds,
  folderId: z.string().min(1),
}, "moveMessages", { summarize: function (r, a) { return { messageIds: a.messageIds }; } });

tool("copy_messages", "[TB-04-05] Copy messages to another folder.", {
  messageIds: messageIds,
  folderId: z.string().min(1),
}, "copyMessages", { summarize: function (r, a) { return { messageIds: a.messageIds }; } });

tool("archive_messages", "[TB-04-06] Archive messages using the account's archive settings.", {
  messageIds: messageIds,
}, "archiveMessages", { summarize: function (r, a) { return { messageIds: a.messageIds }; } });

// ---------- TB-06 Send / TB-07 Share ----------

const SEND_NOTE = " Sends immediately unless mode is \"draft\". Before sending, show the user the recipients, subject and body in chat and get their OK.";

tool("send_email", "[TB-06-01] Compose and send a new email from Thunderbird." + SEND_NOTE, {
  to: emails.min(1),
  cc: emails.optional(),
  bcc: emails.optional(),
  subject: z.string().max(998),
  body: z.string().max(500000),
  isHtml: z.boolean().optional(),
  identityId: z.string().optional(),
  mode: sendMode,
}, "composeSend", { mapArgs: withGate, timeoutMs: sendTimeout, label: sendLabel, summarize: function (r) { return { mode: r.mode }; } });

tool("reply_email", "[TB-06-02] Reply (or reply-all) to a message; your text is placed above the quoted original." + SEND_NOTE, {
  messageId: messageId,
  body: z.string().max(500000),
  replyAll: z.boolean().optional(),
  cc: emails.optional(),
  bcc: emails.optional(),
  mode: sendMode,
}, "replyMessage", { mapArgs: withGate, timeoutMs: sendTimeout, label: sendLabel, summarize: function (r, a) { return { mode: r.mode, messageIds: [a.messageId] }; } });

tool("forward_email", "[TB-07-01/02] Forward a message inline or as an attachment, with an optional note on top." + SEND_NOTE, {
  messageId: messageId,
  to: emails.min(1),
  cc: emails.optional(),
  bcc: emails.optional(),
  body: z.string().max(500000).optional(),
  asAttachment: z.boolean().optional(),
  mode: sendMode,
}, "forwardMessage", { mapArgs: withGate, timeoutMs: sendTimeout, label: sendLabel, summarize: function (r, a) { return { mode: r.mode, messageIds: [a.messageId] }; } });

// ---------- TB-08 Delete ----------

tool("delete_messages", "[TB-08-01/02] Delete messages. By default they go to Trash; permanent:true skips the Trash and cannot be undone. Confirm with the user before deleting.", {
  messageIds: messageIds,
  permanent: z.boolean().optional(),
}, "deleteMessages", { summarize: function (r, a) { return { messageIds: a.messageIds, permanent: !!a.permanent }; } });

// ---------- TB-12 Calendar / TB-13 Events / TB-14 Meetings (Experiment API) ----------

const eventFields = {
  title: z.string().max(500).optional(),
  start: isoDate.optional(),
  end: isoDate.optional(),
  allDay: z.boolean().optional(),
  location: z.string().max(1000).optional(),
  description: z.string().max(20000).optional(),
};

tool("list_calendars", "[TB-12-01] List Thunderbird calendars (ids, names, read-only state).", {}, "listCalendars", { summarize: countOf });

tool("list_events", "[TB-12-02/TB-13-01] List events in a date range (default: next 30 days) across all calendars or one. Recurring events are expanded.", {
  calendarId: z.string().optional(),
  start: isoDate.optional(),
  end: isoDate.optional(),
  limit: limit,
}, "listEvents", { summarize: countOf });

tool("get_event", "[TB-13-02] Get one event's details (time, location, description, attendees).", {
  calendarId: z.string().min(1),
  eventId: z.string().min(1),
}, "getEvent", { summarize: function (r) { return { eventId: r.id }; } });

tool("create_event", "[TB-13-03] Create an event. Dates are ISO 8601 (e.g. 2026-12-10T15:00:00+02:00). End defaults to start + 1 hour.", Object.assign({
  calendarId: z.string().min(1),
}, eventFields, { title: z.string().min(1).max(500), start: isoDate }), "createEvent", { summarize: function (r) { return { eventId: r.id }; } });

tool("update_event", "[TB-13-04] Update an event. Only the fields you pass are changed.", Object.assign({
  calendarId: z.string().min(1),
  eventId: z.string().min(1),
}, eventFields), "updateEvent", { summarize: function (r) { return { eventId: r.id }; } });

tool("delete_event", "[TB-13-05] Delete an event. Confirm with the user first.", {
  calendarId: z.string().min(1),
  eventId: z.string().min(1),
}, "deleteEvent", { summarize: function (r, a) { return { eventId: a.eventId }; } });

tool("list_meetings", "[TB-14-01] List meetings (events that have attendees) in a date range.", {
  calendarId: z.string().optional(),
  start: isoDate.optional(),
  end: isoDate.optional(),
  limit: limit,
}, "listEvents", { mapArgs: function (a) { return Object.assign({}, a, { meetingsOnly: true }); }, summarize: countOf });

tool("create_meeting", "[TB-14-02] Create a meeting: an event with attendees (emails) and an optional organizer email. Note: this saves the meeting in the calendar; it does not email invitations by itself.", Object.assign({
  calendarId: z.string().min(1),
  attendees: emails.min(1),
  organizer: z.string().optional(),
}, eventFields, { title: z.string().min(1).max(500), start: isoDate }), "createEvent", { summarize: function (r) { return { eventId: r.id, attendees: (r.attendees || []).length }; } });

tool("update_meeting", "[TB-14-03] Update a meeting's time, details or attendee list (attendees replaces the whole list).", Object.assign({
  calendarId: z.string().min(1),
  eventId: z.string().min(1),
  attendees: emails.optional(),
}, eventFields), "updateEvent", { summarize: function (r) { return { eventId: r.id }; } });

tool("cancel_meeting", "[TB-14-04] Cancel a meeting (marks it CANCELLED and keeps it in the calendar). Use delete_event to remove it completely.", {
  calendarId: z.string().min(1),
  eventId: z.string().min(1),
}, "cancelMeeting", { summarize: function (r, a) { return { eventId: a.eventId }; } });

// ---------- start ----------

const transport = new StdioServerTransport();
await server.connect(transport);
