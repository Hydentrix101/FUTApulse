const test = require("node:test");
const assert = require("node:assert/strict");

test("CSV cells preserve quoted headers and multi-line answers without shifting columns", async () => {
  const { escapeCsvCell } = await import("../client/src/utils/csv.js");

  assert.equal(
    escapeCsvCell('Question "with", punctuation\r\nand a second line'),
    '"Question ""with"", punctuation\r\nand a second line"'
  );
  assert.equal(escapeCsvCell("\n=1+1"), '"\'\n=1+1"');
});
