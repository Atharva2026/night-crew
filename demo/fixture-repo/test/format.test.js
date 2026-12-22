import assert from "node:assert/strict";
import { test } from "node:test";
import { describeStock, toCents } from "../src/format.js";

test("toCents converts dollars", () => {
  assert.equal(toCents("12.34"), 1234);
  assert.equal(toCents("0.5"), 50);
});

test("describeStock reports counts", () => {
  assert.equal(describeStock(3), "3 in stock");
  assert.equal(describeStock(1), "1 in stock");
});
