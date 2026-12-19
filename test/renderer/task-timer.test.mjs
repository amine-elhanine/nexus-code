import assert from "node:assert/strict";
import { formatElapsedDuration, toTimestampMs } from "../../src/utils/timer.js";

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (error) {
    console.error(`  ✗ ${name}`);
    console.error(error);
    failed++;
  }
}

test("formatElapsedDuration: formats sub-minute, minute, and hour durations cleanly", () => {
  assert.equal(formatElapsedDuration(-500), "0s");
  assert.equal(formatElapsedDuration(0), "0s");
  assert.equal(formatElapsedDuration(999), "0s");
  assert.equal(formatElapsedDuration(5000), "5s");
  assert.equal(formatElapsedDuration(59000), "59s");
  assert.equal(formatElapsedDuration(60000), "1m 00s");
  assert.equal(formatElapsedDuration(65000), "1m 05s");
  assert.equal(formatElapsedDuration(3661000), "1h 01m 01s");
});

test("toTimestampMs: parses positive epoch numbers and ISO timestamps", () => {
  assert.equal(toTimestampMs(1700000000000), 1700000000000);
  assert.equal(toTimestampMs(0), null);
  assert.equal(toTimestampMs(-10), null);
  assert.equal(toTimestampMs("2026-12-02T01:45:00.000Z"), Date.parse("2026-12-02T01:45:00.000Z"));
  assert.equal(toTimestampMs("not-a-date"), null);
  assert.equal(toTimestampMs(null), null);
});

console.log(`passed: ${passed}, failed: ${failed}`);
if (failed > 0) process.exit(1);
