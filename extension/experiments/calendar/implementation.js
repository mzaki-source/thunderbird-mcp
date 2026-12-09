/* global ChromeUtils, Ci, Cc */
"use strict";

// tbCalendar Experiment API (parent process).
// Thunderbird has no official WebExtension calendar API, so this experiment wraps
// the internal calendar interfaces (calICalendar / calIEvent / calIAttendee).
// It goes through the calendar manager only; it never touches the profile's
// SQLite files directly.

var { ExtensionCommon } = ChromeUtils.importESModule("resource://gre/modules/ExtensionCommon.sys.mjs");
var ExtensionError = (function () {
  try {
    return ChromeUtils.importESModule("resource://gre/modules/ExtensionUtils.sys.mjs").ExtensionUtils.ExtensionError;
  } catch (e) {
    return Error;
  }
})();

function loadModule(url, name) {
  try {
    const mod = ChromeUtils.importESModule(url);
    return name ? mod[name] : mod;
  } catch (e) {
    return null;
  }
}

const cal = loadModule("resource:///modules/calendar/calUtils.sys.mjs", "cal");
const CalEvent = loadModule("resource:///modules/CalEvent.sys.mjs", "CalEvent");
const CalAttendee = loadModule("resource:///modules/CalAttendee.sys.mjs", "CalAttendee");

const DAY_MS = 24 * 60 * 60 * 1000;

function fail(msg) {
  throw new ExtensionError(msg);
}

function requireCal() {
  if (!cal || !cal.manager) fail("Thunderbird calendar modules are not available");
  return cal;
}

function getCalendar(calendarId) {
  const c = requireCal().manager.getCalendarById(calendarId);
  if (!c) fail("Calendar not found: " + calendarId);
  return c;
}

function writable(calendar) {
  if (calendar.readOnly) fail("Calendar is read-only: " + calendar.name);
}

function newEvent() {
  if (CalEvent) return new CalEvent();
  return Cc["@mozilla.org/calendar/event;1"].createInstance(Ci.calIEvent);
}

function newAttendee() {
  if (CalAttendee) return new CalAttendee();
  return Cc["@mozilla.org/calendar/attendee;1"].createInstance(Ci.calIAttendee);
}

function toJsDate(dt) {
  if (!dt) return null;
  try {
    return requireCal().dtz.dateTimeToJsDate(dt).toISOString();
  } catch (e) {
    return dt.icalString || null;
  }
}

function toDateTime(iso, allDay) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) fail("Invalid date: " + iso);
  const c = requireCal();
  const dt = c.dtz.jsDateToDateTime(d, c.dtz.defaultTimezone);
  if (allDay) dt.isDate = true;
  return dt;
}

function mailto(email) {
  const e = String(email || "").trim();
  if (!e) return "";
  return /^mailto:/i.test(e) ? e : "mailto:" + e;
}

function serialize(item) {
  const attendees = (item.getAttendees ? item.getAttendees() : []).map(function (a) {
    return {
      email: String(a.id || "").replace(/^mailto:/i, ""),
      name: a.commonName || "",
      role: a.role || "",
      status: a.participationStatus || "",
    };
  });
  return {
    id: item.id,
    calendarId: item.calendar ? item.calendar.id : null,
    calendarName: item.calendar ? item.calendar.name : null,
    title: item.title || "",
    start: toJsDate(item.startDate),
    end: toJsDate(item.endDate),
    allDay: !!(item.startDate && item.startDate.isDate),
    location: item.getProperty ? (item.getProperty("LOCATION") || "") : "",
    description: item.getProperty ? (item.getProperty("DESCRIPTION") || "") : "",
    status: item.status || "",
    organizer: item.organizer ? String(item.organizer.id || "").replace(/^mailto:/i, "") : "",
    attendees: attendees,
    isMeeting: attendees.length > 0,
    recurring: !!item.recurrenceInfo,
  };
}

function applyInput(item, input) {
  if (input.title != null) item.title = String(input.title);
  const allDay = input.allDay === true;
  if (input.start != null) item.startDate = toDateTime(input.start, allDay);
  if (input.end != null) item.endDate = toDateTime(input.end, allDay);
  if (!item.endDate && item.startDate) {
    const end = item.startDate.clone();
    end.hour += 1;
    item.endDate = end;
  }
  if (input.location != null) item.setProperty("LOCATION", String(input.location));
  if (input.description != null) item.setProperty("DESCRIPTION", String(input.description));
  if (Array.isArray(input.attendees)) {
    item.removeAllAttendees();
    input.attendees.forEach(function (email) {
      const id = mailto(email);
      if (!id) return;
      const a = newAttendee();
      a.id = id;
      a.role = "REQ-PARTICIPANT";
      a.participationStatus = "NEEDS-ACTION";
      a.rsvp = "TRUE";
      item.addAttendee(a);
    });
  }
  if (input.organizer != null && String(input.organizer).trim()) {
    const o = newAttendee();
    o.id = mailto(input.organizer);
    o.isOrganizer = true;
    item.organizer = o;
  }
  return item;
}

async function findItem(calendar, eventId) {
  const item = await calendar.getItem(eventId);
  if (!item) fail("Event not found: " + eventId);
  return item;
}

this.tbCalendar = class extends ExtensionCommon.ExtensionAPI {
  getAPI(context) {
    return {
      tbCalendar: {
        async listCalendars() {
          return requireCal().manager.getCalendars().map(function (c) {
            return {
              id: c.id,
              name: c.name,
              type: c.type,
              readOnly: !!c.readOnly,
              disabled: !!c.getProperty("disabled"),
              color: c.getProperty("color") || "",
            };
          });
        },

        async listEvents(calendarId, start, end, meetingsOnly, limit) {
          const c = requireCal();
          const startJs = start ? new Date(start) : new Date();
          const endJs = end ? new Date(end) : new Date(startJs.getTime() + 30 * DAY_MS);
          if (isNaN(startJs.getTime()) || isNaN(endJs.getTime())) fail("Invalid start or end date");
          const rangeStart = c.dtz.jsDateToDateTime(startJs, c.dtz.defaultTimezone);
          const rangeEnd = c.dtz.jsDateToDateTime(endJs, c.dtz.defaultTimezone);
          const calendars = calendarId ? [getCalendar(calendarId)] : c.manager.getCalendars().filter(function (x) { return !x.getProperty("disabled"); });
          const filter = Ci.calICalendar.ITEM_FILTER_TYPE_EVENT | Ci.calICalendar.ITEM_FILTER_CLASS_OCCURRENCES;
          const max = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 500);
          let out = [];
          for (const cal1 of calendars) {
            const items = await cal1.getItemsAsArray(filter, 0, rangeStart, rangeEnd);
            out = out.concat(items.map(serialize));
          }
          if (meetingsOnly) out = out.filter(function (e) { return e.isMeeting; });
          out.sort(function (a, b) { return String(a.start).localeCompare(String(b.start)); });
          return { returned: Math.min(out.length, max), truncated: out.length > max, events: out.slice(0, max) };
        },

        async getEvent(calendarId, eventId) {
          return serialize(await findItem(getCalendar(calendarId), eventId));
        },

        async createEvent(calendarId, input) {
          const calendar = getCalendar(calendarId);
          writable(calendar);
          if (!input || !input.title || !input.start) fail("title and start are required");
          const item = applyInput(newEvent(), input);
          const saved = await calendar.addItem(item);
          return serialize(saved || item);
        },

        async updateEvent(calendarId, eventId, input) {
          const calendar = getCalendar(calendarId);
          writable(calendar);
          const oldItem = await findItem(calendar, eventId);
          const newItem = applyInput(oldItem.clone(), input || {});
          const saved = await calendar.modifyItem(newItem, oldItem);
          return serialize(saved || newItem);
        },

        async deleteEvent(calendarId, eventId) {
          const calendar = getCalendar(calendarId);
          writable(calendar);
          const item = await findItem(calendar, eventId);
          await calendar.deleteItem(item);
          return { deleted: true, eventId: eventId };
        },

        async cancelEvent(calendarId, eventId) {
          const calendar = getCalendar(calendarId);
          writable(calendar);
          const oldItem = await findItem(calendar, eventId);
          const newItem = oldItem.clone();
          newItem.status = "CANCELLED";
          const saved = await calendar.modifyItem(newItem, oldItem);
          return serialize(saved || newItem);
        },
      },
    };
  }
};
