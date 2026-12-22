import assert from "node:assert/strict";
import { test } from "node:test";
import { isEmptyOrder, parseQuantity } from "../src/parse.js";

test("parseQuantity reads whole numbers", () => {
  assert.equal(parseQuantity("12"), 12);
  assert.equal(parseQuantity("007"), 7);
});

test("parseQuantity falls back to zero for text", () => {
  assert.equal(parseQuantity("many"), 0);
});

test("a non-empty order is not empty", () => {
  assert.equal(isEmptyOrder(5), false);
  assert.equal(isEmptyOrder(1), false);
});
