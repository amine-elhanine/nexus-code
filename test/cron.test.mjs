// Cron engine tests (electron/cron.ts): parsing, ranges/steps/names/macros,
// Vixie DOM/DOW semantics, next-occurrence math (including impossible dates
// and leap day), and human-readable descriptions.
import test from "node:test";
import assert from "node:assert/strict";
import {
  parseCronExpression,
  validateCron,
  cronMatches,
  nextCronOccurrence,
  describeCron,
  CronParseError,
} from "../dist-electron/cron.js";

test("cron: parses fields, ranges, lists and steps", () => {
  const schedule = parseCronExpression("*/15 9-17 * * 1-5");
  assert.deepEqual(schedule.minutes, [0, 15, 30, 45]);
  assert.deepEqual(schedule.hours, [9, 10, 11, 12, 13, 14, 15, 16, 17]);
  assert.deepEqual(schedule.daysOfMonth, Array.from({ length: 31 }, (_, i) => i + 1));
  assert.equal(schedule.domRestricted, false);
  assert.equal(schedule.dowRestricted, true);
  assert.deepEqual(schedule.daysOfWeek, [1, 2, 3, 4, 5]);

  const list = parseCronExpression("5,10,20-22/2 0 1,15 1-3,12 *");
  assert.deepEqual(list.minutes, [5, 10, 20, 22]);
  assert.deepEqual(list.hours, [0]);
  assert.deepEqual(list.daysOfMonth, [1, 15]);
  assert.deepEqual(list.months, [1, 2, 3, 12]);
});

test("cron: macros expand to classic expressions", () => {
  assert.equal(parseCronExpression("@hourly").expression, "0 * * * *");
  assert.equal(parseCronExpression("@daily").expression, "0 0 * * *");
  assert.equal(parseCronExpression("@midnight").expression, "0 0 * * *");
  assert.equal(parseCronExpression("@weekly").expression, "0 0 * * 0");
  assert.equal(parseCronExpression("@monthly").expression, "0 0 1 * *");
  assert.equal(parseCronExpression("@yearly").expression, "0 0 1 1 *");
  assert.equal(parseCronExpression("@annually").expression, "0 0 1 1 *");
});

test("cron: month and weekday names + Sunday 0/7", () => {
  const named = parseCronExpression("30 8 * jan mon-fri");
  assert.deepEqual(named.months, [1]);
  assert.deepEqual(named.daysOfWeek, [1, 2, 3, 4, 5]);
  const sunday7 = parseCronExpression("0 12 * * 7");
  assert.deepEqual(sunday7.daysOfWeek, [0]);
  const sunday0 = parseCronExpression("0 12 * * 0");
  assert.deepEqual(sunday0.daysOfWeek, [0]);
  const weekend = parseCronExpression("0 12 * * sat,sun");
  assert.deepEqual(weekend.daysOfWeek, [0, 6]);
});

test("cron: invalid expressions throw clear errors", () => {
  const invalid = [
    "",
    "* * * *",
    "* * * * * *",
    "60 * * * *",
    "* 24 * * *",
    "* * 0 * *",
    "* * 32 * *",
    "* * * 0 *",
    "* * * 13 *",
    "* * * * 8",
    "*/0 * * * *",
    "5-2 * * * *",
    "abc * * * *",
    "1,,2 * * * *",
    "@nope",
  ];
  for (const expression of invalid) {
    const result = validateCron(expression);
    assert.equal(result.valid, false, `expected "${expression}" to be invalid`);
    assert.ok(result.error && result.error.length > 0);
    assert.throws(() => parseCronExpression(expression), CronParseError);
  }
});

test("cron: cronMatches applies DOM/DOW OR semantics", () => {
  // 2026-01-05 is a Monday, and the 5th of the month.
  const mondayFifth = new Date(2026, 0, 5, 0, 0, 0, 0);
  assert.equal(cronMatches("0 0 5 * 1", mondayFifth), true);
  // 2026-01-06 is Tuesday the 6th → neither the 5th nor a Monday.
  assert.equal(cronMatches("0 0 5 * 1", new Date(2026, 0, 6, 0, 0, 0, 0)), false);
  // 2026-01-01 is Thursday the 1st → neither the 5th nor a Monday.
  assert.equal(cronMatches("0 0 5 * 1", new Date(2026, 0, 1, 0, 0, 0, 0)), false);
  // Only DOM restricted: the 5th matches regardless of weekday.
  assert.equal(cronMatches("0 0 5 * *", new Date(2026, 0, 5, 0, 0, 0, 0)), true);
  // Only DOW restricted: Mondays match regardless of day-of-month.
  assert.equal(cronMatches("0 0 * * 1", new Date(2026, 0, 12, 0, 0, 0, 0)), true);
});

test("cron: nextCronOccurrence is strictly after the reference time", () => {
  const from = new Date(2026, 0, 1, 10, 7, 30);
  const next = nextCronOccurrence("*/15 * * * *", from);
  assert.equal(next.getTime(), new Date(2026, 0, 1, 10, 15, 0, 0).getTime());

  // Exactly on an occurrence → skip to the next one.
  const exactly = nextCronOccurrence("0 9 * * *", new Date(2026, 0, 1, 9, 0, 0));
  assert.equal(exactly.getTime(), new Date(2026, 0, 2, 9, 0, 0, 0).getTime());

  // Daily 09:00 after 10:07 rolls to tomorrow.
  const daily = nextCronOccurrence("0 9 * * *", from);
  assert.equal(daily.getTime(), new Date(2026, 0, 2, 9, 0, 0, 0).getTime());
});

test("cron: weekday schedules roll to Monday after Friday", () => {
  // 2026-01-02 is a Friday.
  const friday = new Date(2026, 0, 2, 10, 0, 0);
  const next = nextCronOccurrence("0 9 * * 1-5", friday);
  assert.equal(next.getDay(), 1);
  assert.equal(next.getDate(), 5);
  assert.equal(next.getMonth(), 0);
  assert.equal(next.getFullYear(), 2026);
  assert.equal(next.getHours(), 9);
  assert.equal(next.getMinutes(), 0);
});

test("cron: DOM/DOW OR rule picks whichever comes first", () => {
  // 0 0 1 * 1 = 1st of the month OR any Monday.
  // From Friday 2026-01-02 → Monday 2026-01-05 wins over Feb 1.
  const next = nextCronOccurrence("0 0 1 * 1", new Date(2026, 0, 2, 0, 0, 0));
  assert.equal(next.getMonth(), 0);
  assert.equal(next.getDate(), 5);
  assert.equal(next.getDay(), 1);
});

test("cron: leap day schedules find the next leap year; impossible dates return null", () => {
  const leap = nextCronOccurrence("0 0 29 2 *", new Date(2026, 2, 1, 0, 0, 0));
  assert.equal(leap.getFullYear(), 2028);
  assert.equal(leap.getMonth(), 1);
  assert.equal(leap.getDate(), 29);
  assert.equal(nextCronOccurrence("0 0 30 2 *", new Date(2026, 0, 1, 0, 0, 0)), null);
});

test("cron: describeCron produces readable labels", () => {
  assert.equal(describeCron("*/15 * * * *"), "Every 15 minutes");
  assert.equal(describeCron("0 * * * *"), "Every hour at :00");
  assert.match(describeCron("0 9 * * *"), /Every day at 09:00/);
  assert.match(describeCron("0 9 * * 1-5"), /Weekdays at 09:00/);
  assert.match(describeCron("0 9 * * 1"), /Every Monday at 09:00/);
  assert.match(describeCron("0 9 1 * *"), /On day 1 of the month at 09:00/);
  assert.match(describeCron("30 8 15 6 *"), /On day 15 of the month in June at 08:30/);
  assert.equal(describeCron("not a cron"), "not a cron");
});
