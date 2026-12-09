"use strict";

// Thunderbird MCP Bridge - MailExtension background script (v0.2, all core domains).
// Receives JSON requests from the native messaging host and maps them onto the
// official Thunderbird WebExtension (messenger.*) API for mail, and onto the
// tbCalendar Experiment API for calendar / events / meetings.
//
// Safety: this file never logs message bodies. Only ids, counts and status.

const NATIVE_HOST = "tb_mcp_host";
const CONFIRM_TIMEOUT_MS = 5 * 60 * 1000; // optional send gate: 5 minutes
const MAX_LIST = 200;
const MAX_BODY_CHARS = 100000;
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;

let port = null;
let reconnectTimer = null;
const pendingConfirms = new Map(); // confirmId -> { details, resolve, timeout, windowId }

// ---------- native messaging connection ----------

function connectNative() {
  try {
    port = browser.runtime.connectNative(NATIVE_HOST);
    port.onMessage.addListener(onMessage);
    port.onDisconnect.addListener(onDisconnect);
    console.log("[tb-mcp] connected to native host");
  } catch (err) {
    console.log("[tb-mcp] connectNative failed: " + ((err && err.message) ? err.message : err));
    port = null;
    scheduleReconnect();
  }
}

function onDisconnect() {
  port = null;
  console.log("[tb-mcp] native host disconnected");
  scheduleReconnect();
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(function () {
    reconnectTimer = null;
    connectNative();
  }, 5000);
}

async function onMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  const id = msg.id;
  const method = msg.method;
  const params = msg.params || {};
  try {
    const result = await dispatch(method, params);
    safePost({ id: id, result: result });
  } catch (err) {
    safePost({ id: id, error: { message: String((err && err.message) || err) } });
  }
}

function safePost(obj) {
  try {
    if (port) port.postMessage(obj);
  } catch (e) {
    console.log("[tb-mcp] postMessage failed");
  }
}

const HANDLERS = {
  // TB-02 Read
  listAccounts: listAccounts,
  listFolders: listFolders,
  listMessages: listMessages,
  getMessage: getMessage,
  searchMessages: searchMessages,
  listAttachments: listAttachments,
  getAttachment: getAttachment,
  // TB-04 Update
  updateMessages: updateMessages,
  listTags: listTags,
  moveMessages: moveMessages,
  copyMessages: copyMessages,
  archiveMessages: archiveMessages,
  // TB-06 Send / TB-07 Share
  composeSend: composeSend,
  replyMessage: replyMessage,
  forwardMessage: forwardMessage,
  // TB-08 Delete
  deleteMessages: deleteMessages,
  // TB-12 / TB-13 / TB-14 Calendar, events, meetings (Experiment API)
  listCalendars: function () { return calendarApi().listCalendars(); },
  listEvents: function (p) { return calendarApi().listEvents(str(p.calendarId), str(p.start), str(p.end), !!p.meetingsOnly, clampLimit(p.limit)); },
  getEvent: function (p) { return calendarApi().getEvent(req(p.calendarId, "calendarId"), req(p.eventId, "eventId")); },
  createEvent: function (p) { return calendarApi().createEvent(req(p.calendarId, "calendarId"), eventInput(p)); },
  updateEvent: function (p) { return calendarApi().updateEvent(req(p.calendarId, "calendarId"), req(p.eventId, "eventId"), eventInput(p)); },
  deleteEvent: function (p) { return calendarApi().deleteEvent(req(p.calendarId, "calendarId"), req(p.eventId, "eventId")); },
  cancelMeeting: function (p) { return calendarApi().cancelEvent(req(p.calendarId, "calendarId"), req(p.eventId, "eventId")); },
};

async function dispatch(method, params) {
  const fn = Object.prototype.hasOwnProperty.call(HANDLERS, method) ? HANDLERS[method] : null;
  if (!fn) throw new Error("Unknown method: " + method);
  return fn(params || {});
}

// ---------- helpers ----------

function str(v) { return v == null ? "" : String(v); }

function req(v, name) {
  const s = str(v).trim();
  if (!s) throw new Error(name + " is required");
  return s;
}

function clampLimit(v) {
  const n = parseInt(v, 10);
  if (!Number.isInteger(n) || n < 1) return 20;
  return Math.min(n, MAX_LIST);
}

function toMessageId(v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new Error("messageId must be a positive integer");
  return n;
}

function toMessageIds(list) {
  const arr = Array.isArray(list) ? list : [list];
  if (!arr.length) throw new Error("messageIds must not be empty");
  if (arr.length > MAX_LIST) throw new Error("At most " + MAX_LIST + " messages per call");
  return arr.map(toMessageId);
}

function normalizeList(v) {
  if (v == null) return [];
  const arr = Array.isArray(v) ? v : [v];
  return arr.map(function (x) { return String(x).trim(); }).filter(Boolean);
}

function summarize(m) {
  return {
    id: String(m.id),
    subject: m.subject,
    author: m.author,
    recipients: m.recipients || [],
    date: m.date ? new Date(m.date).toISOString() : null,
    read: m.read,
    flagged: m.flagged,
    junk: m.junk,
    tags: m.tags || [],
    folderId: m.folder ? m.folder.id : null,
  };
}

// Collect up to `limit` messages across pages of a MessageList.
async function collect(page, limit) {
  const out = [];
  let cur = page;
  while (cur) {
    const msgs = cur.messages || [];
    for (let i = 0; i < msgs.length && out.length < limit; i++) out.push(msgs[i]);
    if (out.length >= limit || !cur.id) break;
    cur = await browser.messages.continueList(cur.id);
  }
  return out;
}

async function getFolder(folderId) {
  const id = req(folderId, "folderId");
  return browser.folders.get(id);
}

function extractPlainText(parts) {
  const out = [];
  const walk = function (p) {
    if (!p) return;
    const ct = (p.contentType || "").toLowerCase();
    if (ct.indexOf("text/plain") >= 0 && typeof p.body === "string") out.push(p.body);
    const subs = p.parts || [];
    for (let i = 0; i < subs.length; i++) walk(subs[i]);
  };
  const list = parts || [];
  for (let i = 0; i < list.length; i++) walk(list[i]);
  return out.join("\n\n");
}

function extractHtml(parts) {
  let html = "";
  const walk = function (p) {
    if (!p || html) return;
    const ct = (p.contentType || "").toLowerCase();
    if (ct.indexOf("text/html") >= 0 && typeof p.body === "string") { html = p.body; return; }
    (p.parts || []).forEach(walk);
  };
  (parts || []).forEach(walk);
  return html;
}

function htmlToText(html) {
  return String(html || "")
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function calendarApi() {
  if (!browser.tbCalendar) throw new Error("Calendar Experiment API is not available in this Thunderbird build");
  return browser.tbCalendar;
}

function eventInput(p) {
  return {
    title: p.title == null ? null : String(p.title),
    start: p.start == null ? null : String(p.start),
    end: p.end == null ? null : String(p.end),
    allDay: typeof p.allDay === "boolean" ? p.allDay : null,
    location: p.location == null ? null : String(p.location),
    description: p.description == null ? null : String(p.description),
    attendees: Array.isArray(p.attendees) ? normalizeList(p.attendees) : null,
    organizer: p.organizer == null ? null : String(p.organizer),
  };
}

// ---------- TB-02 Read ----------

async function listAccounts() {
  const accounts = await browser.accounts.list(false);
  return accounts.map(function (a) {
    return {
      id: a.id,
      name: a.name,
      type: a.type,
      identities: (a.identities || []).map(function (i) {
        return { id: i.id, email: i.email, name: i.name, label: i.label };
      }),
    };
  });
}

async function listFolders(params) {
  const accountId = params && params.accountId;
  const accounts = await browser.accounts.list(true);
  const out = [];
  const walk = function (folder, path) {
    out.push({
      id: folder.id,
      name: folder.name,
      path: path,
      type: folder.type || (folder.specialUse && folder.specialUse[0]) || null,
      accountId: folder.accountId,
    });
    const subs = folder.subFolders || [];
    for (let i = 0; i < subs.length; i++) walk(subs[i], path + "/" + subs[i].name);
  };
  accounts.forEach(function (a) {
    if (accountId && a.id !== accountId) return;
    const roots = (a.rootFolder && a.rootFolder.subFolders) ? a.rootFolder.subFolders : (a.folders || []);
    roots.forEach(function (r) { walk(r, r.name); });
  });
  return out;
}

async function listMessages(params) {
  const folder = await getFolder(params.folderId);
  const limit = clampLimit(params.limit);
  const page = await browser.messages.list(folder.id || folder);
  const msgs = await collect(page, limit);
  return { folderId: folder.id, returned: msgs.length, messages: msgs.map(summarize) };
}

async function getMessage(params) {
  const id = toMessageId(params.messageId);
  const header = await browser.messages.get(id);
  const full = await browser.messages.getFull(id);
  let bodyText = extractPlainText(full.parts);
  if (!bodyText) bodyText = htmlToText(extractHtml(full.parts));
  const truncated = bodyText.length > MAX_BODY_CHARS;
  return {
    message: summarize(header),
    cc: header.ccList || [],
    bcc: header.bccList || [],
    headerMessageId: header.headerMessageId || "",
    bodyText: bodyText.slice(0, MAX_BODY_CHARS),
    truncated: truncated,
  };
}

async function searchMessages(params) {
  params = params || {};
  const query = {};
  if (params.text) query.fullText = String(params.text);
  if (params.subject) query.subject = String(params.subject);
  if (params.from) query.author = String(params.from);
  if (params.to) query.recipients = String(params.to);
  if (typeof params.unread === "boolean") query.read = !params.unread;
  if (typeof params.flagged === "boolean") query.flagged = params.flagged;
  if (params.fromDate) query.fromDate = new Date(String(params.fromDate));
  if (params.toDate) query.toDate = new Date(String(params.toDate));
  if (params.folderId) query.folderId = String(params.folderId);
  if (!Object.keys(query).length) throw new Error("At least one search filter is required");
  const limit = clampLimit(params.limit);
  query.messagesPerPage = Math.min(limit, 100);
  const page = await browser.messages.query(query);
  const msgs = await collect(page, limit);
  return { returned: msgs.length, messages: msgs.map(summarize) };
}

async function listAttachments(params) {
  const id = toMessageId(params.messageId);
  const atts = await browser.messages.listAttachments(id);
  return atts.map(function (a) {
    return { partName: a.partName, name: a.name, contentType: a.contentType, size: a.size };
  });
}

async function getAttachment(params) {
  const id = toMessageId(params.messageId);
  const partName = req(params.partName, "partName");
  const file = await browser.messages.getAttachmentFile(id, partName);
  if (file.size > MAX_ATTACHMENT_BYTES) {
    throw new Error("Attachment is larger than " + MAX_ATTACHMENT_BYTES + " bytes");
  }
  const type = (file.type || "").toLowerCase();
  const isText = type.indexOf("text/") === 0 || /json|xml|csv|javascript/.test(type);
  if (isText) {
    return { name: file.name, contentType: file.type, size: file.size, encoding: "utf8", content: await file.text() };
  }
  const buf = new Uint8Array(await file.arrayBuffer());
  let bin = "";
  for (let i = 0; i < buf.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
  }
  return { name: file.name, contentType: file.type, size: file.size, encoding: "base64", content: btoa(bin) };
}

// ---------- TB-04 Update ----------

async function updateMessages(params) {
  const ids = toMessageIds(params.messageIds);
  const props = {};
  if (typeof params.read === "boolean") props.read = params.read;
  if (typeof params.flagged === "boolean") props.flagged = params.flagged;
  if (typeof params.junk === "boolean") props.junk = params.junk;
  if (Array.isArray(params.tags)) props.tags = normalizeList(params.tags);
  if (!Object.keys(props).length) throw new Error("Nothing to update (read, flagged, junk or tags)");
  for (let i = 0; i < ids.length; i++) await browser.messages.update(ids[i], props);
  return { updated: ids.length, changes: Object.keys(props) };
}

async function listTags() {
  const api = (browser.messages.tags && browser.messages.tags.list) ? browser.messages.tags : null;
  const tags = api ? await api.list() : await browser.messages.listTags();
  return tags.map(function (t) { return { key: t.key, tag: t.tag, color: t.color }; });
}

async function moveMessages(params) {
  const ids = toMessageIds(params.messageIds);
  const folder = await getFolder(params.folderId);
  await browser.messages.move(ids, folder.id || folder);
  return { moved: ids.length, folderId: folder.id };
}

async function copyMessages(params) {
  const ids = toMessageIds(params.messageIds);
  const folder = await getFolder(params.folderId);
  await browser.messages.copy(ids, folder.id || folder);
  return { copied: ids.length, folderId: folder.id };
}

async function archiveMessages(params) {
  const ids = toMessageIds(params.messageIds);
  await browser.messages.archive(ids);
  return { archived: ids.length };
}

// ---------- TB-06 Send / TB-07 Share ----------

// mode: "send" (default) sends immediately, "draft" only saves a draft.
// requireConfirm: optional extra gate (off by default) that opens a Send/Cancel
// window inside Thunderbird before sending.
async function finishCompose(tab, params, details) {
  const mode = params.mode === "draft" ? "draft" : "send";
  if (mode === "draft") {
    await saveDraft(tab.id);
    await closeComposeWindow(tab);
    return { mode: "draft" };
  }
  if (params.requireConfirm === true) {
    const decision = await openConfirmWindow("c-" + Date.now() + "-" + Math.floor(Math.random() * 1e6), details);
    if (decision !== "send") {
      await saveDraft(tab.id);
      await closeComposeWindow(tab);
      return { mode: decision === "timeout" ? "timeout" : "cancelled_by_user" };
    }
  }
  await browser.compose.sendMessage(tab.id);
  return { mode: "sent" };
}

function composeDetails(params, requireTo) {
  const to = normalizeList(params.to);
  if (requireTo && !to.length) throw new Error("At least one recipient (to) is required");
  const details = {};
  if (to.length) details.to = to;
  const cc = normalizeList(params.cc);
  const bcc = normalizeList(params.bcc);
  if (cc.length) details.cc = cc;
  if (bcc.length) details.bcc = bcc;
  if (params.subject != null) details.subject = String(params.subject);
  if (params.isHtml === true) {
    details.isPlainText = false;
    if (params.body != null) details.body = String(params.body);
  } else {
    details.isPlainText = true;
    if (params.body != null) details.plainTextBody = String(params.body);
  }
  if (params.identityId) details.identityId = String(params.identityId);
  return details;
}

async function composeSend(params) {
  const details = composeDetails(params, true);
  const tab = await browser.compose.beginNew(details);
  const result = await finishCompose(tab, params, await previewOf(tab.id));
  return Object.assign({ kind: "new" }, result);
}

async function replyMessage(params) {
  const id = toMessageId(params.messageId);
  const replyType = params.replyAll === true ? "replyToAll" : "replyToSender";
  const tab = await browser.compose.beginReply(id, replyType);
  if (params.body != null) {
    const cur = await browser.compose.getComposeDetails(tab.id);
    const extra = composeDetails({ cc: params.cc, bcc: params.bcc }, false);
    if (cur.isPlainText) {
      extra.plainTextBody = String(params.body) + "\n\n" + (cur.plainTextBody || "");
      extra.isPlainText = true;
    } else {
      extra.body = "<p>" + escapeHtml(String(params.body)).replace(/\n/g, "<br>") + "</p>" + (cur.body || "");
      extra.isPlainText = false;
    }
    await browser.compose.setComposeDetails(tab.id, extra);
  }
  const result = await finishCompose(tab, params, await previewOf(tab.id));
  return Object.assign({ kind: replyType, messageId: String(id) }, result);
}

async function forwardMessage(params) {
  const id = toMessageId(params.messageId);
  const forwardType = params.asAttachment === true ? "forwardAsAttachment" : "forwardInline";
  const details = composeDetails(params, true);
  delete details.plainTextBody;
  delete details.body;
  delete details.isPlainText;
  const tab = await browser.compose.beginForward(id, forwardType, details);
  if (params.body != null) {
    const cur = await browser.compose.getComposeDetails(tab.id);
    if (cur.isPlainText) {
      await browser.compose.setComposeDetails(tab.id, { plainTextBody: String(params.body) + "\n\n" + (cur.plainTextBody || "") });
    } else {
      await browser.compose.setComposeDetails(tab.id, { body: "<p>" + escapeHtml(String(params.body)).replace(/\n/g, "<br>") + "</p>" + (cur.body || "") });
    }
  }
  const result = await finishCompose(tab, params, await previewOf(tab.id));
  return Object.assign({ kind: forwardType, messageId: String(id) }, result);
}

async function previewOf(tabId) {
  const d = await browser.compose.getComposeDetails(tabId);
  let from = "";
  if (d.identityId) {
    try {
      const accounts = await browser.accounts.list(false);
      accounts.forEach(function (a) {
        (a.identities || []).forEach(function (i) { if (i.id === d.identityId) from = i.email; });
      });
    } catch (e) {}
  }
  return {
    from: from || (Array.isArray(d.from) ? d.from.join(", ") : str(d.from)),
    to: d.to || [],
    cc: d.cc || [],
    bcc: d.bcc || [],
    subject: d.subject || "",
    body: d.isPlainText ? (d.plainTextBody || "") : htmlToText(d.body || ""),
  };
}

// compose.saveMessage (TB 102+) is the official API; saveDraft is not.
async function saveDraft(tabId) {
  if (browser.compose.saveMessage) return browser.compose.saveMessage(tabId, { mode: "draft" });
  throw new Error("compose.saveMessage is not available");
}

function escapeHtml(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

async function closeComposeWindow(tab) {
  try {
    if (tab && tab.windowId != null) await browser.windows.remove(tab.windowId);
  } catch (e) {
    // best effort; the draft is already saved
  }
}

// ---------- TB-08 Delete ----------

async function deleteMessages(params) {
  const ids = toMessageIds(params.messageIds);
  const permanent = params.permanent === true;
  await browser.messages.delete(ids, permanent);
  return { deleted: ids.length, permanent: permanent };
}

// ---------- optional send gate (confirmation popup) ----------

browser.runtime.onMessage.addListener(function (msg, sender) {
  if (!msg || !msg.type) return undefined;
  // Only accept messages from this extension's own pages.
  if (sender && sender.id && sender.id !== browser.runtime.id) return undefined;
  if (msg.type === "confirm:get") {
    const entry = pendingConfirms.get(msg.id);
    return Promise.resolve({ details: entry ? entry.details : null });
  }
  if (msg.type === "confirm:send") {
    resolveConfirm(msg.id, "send");
    return Promise.resolve({ ok: true });
  }
  if (msg.type === "confirm:cancel") {
    resolveConfirm(msg.id, "cancel");
    return Promise.resolve({ ok: true });
  }
  return undefined;
});

browser.windows.onRemoved.addListener(function (windowId) {
  pendingConfirms.forEach(function (entry, id) {
    if (entry.windowId === windowId) resolveConfirm(id, "cancel");
  });
});

function resolveConfirm(id, decision) {
  const entry = pendingConfirms.get(id);
  if (!entry) return;
  pendingConfirms.delete(id);
  if (entry.timeout) clearTimeout(entry.timeout);
  if (entry.windowId != null) {
    try { browser.windows.remove(entry.windowId); } catch (e) {}
  }
  entry.resolve(decision);
}

function openConfirmWindow(id, details) {
  return new Promise(function (resolve) {
    const entry = { details: details, resolve: resolve, timeout: null, windowId: null };
    pendingConfirms.set(id, entry);
    entry.timeout = setTimeout(function () { resolveConfirm(id, "timeout"); }, CONFIRM_TIMEOUT_MS);
    browser.windows.create({
      type: "popup",
      url: browser.runtime.getURL("confirm.html?id=" + encodeURIComponent(id)),
      width: 500,
      height: 700,
    }).then(function (win) {
      const cur = pendingConfirms.get(id);
      if (cur) { cur.windowId = win.id; } else { try { browser.windows.remove(win.id); } catch (e) {} }
    }).catch(function () { resolveConfirm(id, "cancel"); });
  });
}

connectNative();
