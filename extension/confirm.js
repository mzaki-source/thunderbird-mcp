"use strict";

// Confirmation popup for the two-key send gate.
// Loads the pending email details from the background page and asks the user
// to click Send or Cancel. Nothing is sent from this page directly: the
// background page performs the send only on the "send" action.

const params = new URLSearchParams(location.search);
const confirmId = params.get("id") || "";

function setText(sel, value) {
  const el = document.getElementById(sel);
  if (el) el.textContent = value == null ? "" : String(value);
}

function respond(msg) {
  try {
    browser.runtime.sendMessage(msg).catch(function () {});
  } catch (e) {}
  window.close();
}

async function load() {
  let details = null;
  try {
    const resp = await browser.runtime.sendMessage({ type: "confirm:get", id: confirmId });
    details = resp && resp.details ? resp.details : null;
  } catch (e) {
    details = null;
  }
  if (!details) {
    setText("subject", "Error: could not load email details. Close this window.");
    return;
  }
  setText("from", details.from || "");
  setText("to", Array.isArray(details.to) ? details.to.join(", ") : (details.to || ""));
  setText("cc", Array.isArray(details.cc) ? details.cc.join(", ") : (details.cc || ""));
  setText("bcc", Array.isArray(details.bcc) ? details.bcc.join(", ") : (details.bcc || ""));
  setText("subject", details.subject || "");
  setText("body", details.body || "");
}

document.getElementById("send").addEventListener("click", function () {
  respond({ type: "confirm:send", id: confirmId });
});
document.getElementById("cancel").addEventListener("click", function () {
  respond({ type: "confirm:cancel", id: confirmId });
});

load();
