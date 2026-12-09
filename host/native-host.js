#!/usr/bin/env node
"use strict";

// Native messaging host for the Thunderbird MCP Bridge (mail-only MVP).
//
// Spawned by Thunderbird via browser.runtime.connectNative("tb_mcp_host").
// Bridges two transports:
//   (A) Thunderbird <-> this process: native messaging over stdin/stdout
//       (4-byte little-endian length prefix + UTF-8 JSON).
//   (B) MCP server  <-> this process: a Windows named pipe, newline-delimited JSON.

const os = require("node:os");
const net = require("node:net");

const PIPE_NAME = "\\\\.\\pipe\\tb-mcp-" + sanitize(process.env.USERNAME || (os.userInfo() && os.userInfo().username) || "user");
const MAX_REQUEST_LINE = 1024 * 1024; // 1 MB cap per pipe request line

function sanitize(s) {
  return String(s || "user").replace(/[^a-zA-Z0-9_-]/g, "");
}

// pending: id -> socket (the MCP server connection waiting for a reply)
const pending = new Map();
let nextId = 1;

function writeToPipe(socket, obj) {
  try {
    socket.write(JSON.stringify(obj) + "\n");
  } catch (e) {
    // best effort
  }
}

// ---------- transport A: native messaging (stdin/stdout) ----------

let stdinBuffer = Buffer.alloc(0);
process.stdin.on("data", function (chunk) {
  stdinBuffer = Buffer.concat([stdinBuffer, chunk]);
  while (stdinBuffer.length >= 4) {
    const len = stdinBuffer.readInt32LE(0);
    if (stdinBuffer.length < 4 + len) break;
    const payload = stdinBuffer.slice(4, 4 + len).toString("utf8");
    stdinBuffer = stdinBuffer.slice(4 + len);
    let msg;
    try { msg = JSON.parse(payload); } catch (e) { continue; }
    onFromExtension(msg);
  }
});

// A native messaging host MUST exit when stdin closes, otherwise Thunderbird
// blocks waiting for the process to terminate.
process.stdin.on("end", function () { process.exit(0); });
process.stdin.on("error", function () { process.exit(0); });

function writeToExtension(obj) {
  const payload = Buffer.from(JSON.stringify(obj), "utf8");
  const header = Buffer.alloc(4);
  header.writeInt32LE(payload.length, 0);
  process.stdout.write(Buffer.concat([header, payload]));
}

function onFromExtension(msg) {
  if (!msg || typeof msg.id === "undefined") return;
  const socket = pending.get(msg.id);
  if (!socket) return;
  pending.delete(msg.id);
  const resp = msg.error ? { error: msg.error } : { result: msg.result };
  writeToPipe(socket, resp);
}

// ---------- transport B: named pipe (MCP server) ----------

const server = net.createServer(function (socket) {
  socket.setEncoding("utf8");
  let buf = "";
  socket.on("data", function (d) {
    buf += d;
    if (buf.length > MAX_REQUEST_LINE) {
      // Oversized request line: drop the connection.
      socket.destroy();
      return;
    }
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, "");
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      let req;
      try { req = JSON.parse(line); } catch (e) {
        writeToPipe(socket, { error: { message: "invalid JSON request" } });
        continue;
      }
      const id = nextId++;
      pending.set(id, socket);
      writeToExtension({ id: id, method: req.method, params: req.params || {} });
    }
  });
  socket.on("close", function () {
    pending.forEach(function (s, id) { if (s === socket) pending.delete(id); });
  });
  socket.on("error", function () {});
});

server.on("error", function (err) {
  console.error("[tb-mcp-host] pipe error: " + (err && err.message ? err.message : err));
});

server.listen(PIPE_NAME, function () {
  // Ready. The MCP server can now connect over the named pipe.
});
