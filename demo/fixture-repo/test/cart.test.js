import assert from "node:assert/strict";
import { test } from "node:test";
import { addItem, firstItem } from "../src/cart.js";

test("firstItem returns the first element", () => {
  assert.equal(firstItem(["a", "b"]), "a");
});

test("firstItem of an empty list is undefined", () => {
  assert.equal(firstItem([]), undefined);
});

test("addItem returns a new list and leaves the old one alone", () => {
  const items = ["a"];
  assert.deepEqual(addItem(items, "b"), ["a", "b"]);
  assert.deepEqual(items, ["a"]);
});
