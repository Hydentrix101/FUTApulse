const test = require("node:test");
const assert = require("node:assert/strict");

test("calendar export uses campus time, defaults missing end times, and escapes text", async () => {
  const { createIcsCalendarContent } = await import("../client/src/utils/calendar.js");
  const content = createIcsCalendarContent({
    id: "event-ics-test",
    title: "Tech, Night; Meetup\nFinal",
    startTime: "2026-12-03T10:00:00",
    venue: "Hall, A; West"
  }, new Date("2026-12-02T18:00:00.000Z"));

  assert.match(content, /DTSTART:20261203T090000Z/);
  assert.match(content, /DTEND:20261203T110000Z/);
  assert.match(content, /SUMMARY:Tech\\, Night\\; Meetup\\nFinal/);
  assert.match(content, /LOCATION:Hall\\, A\\; West/);
  assert.ok(content.endsWith("\r\n"));
});

test("calendar export preserves explicit end time and folds lines at UTF-8 byte boundaries", async () => {
  const { createIcsCalendarContent } = await import("../client/src/utils/calendar.js");
  const content = createIcsCalendarContent({
    id: "long-event",
    title: "Campus Meetup ".repeat(12),
    startTime: "2026-12-03T10:00:00",
    endTime: "2026-12-03T12:30:00"
  });
  const lines = content.split("\r\n").filter(Boolean);

  assert.ok(lines.includes("DTEND:20261203T113000Z"));
  assert.ok(lines.every((line) => Buffer.byteLength(line, "utf8") <= 75));
  assert.throws(() => createIcsCalendarContent({
    startTime: "2026-12-03T10:00:00",
    endTime: "2026-12-03T09:00:00"
  }), /valid end time/);
});
