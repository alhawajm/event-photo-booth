import assert from "node:assert/strict";
import test from "node:test";
import { nextTab, layoutProgress, galleryItems, framedGroups, layoutSignature, favoritePlacement } from "./workflow.mjs";

test("tabs wrap and provide Home and End navigation", () => {
  assert.equal(nextTab("camera", "ArrowLeft"), "print");
  assert.equal(nextTab("print", "ArrowRight"), "camera");
  assert.equal(nextTab("gallery", "Home"), "camera");
  assert.equal(nextTab("gallery", "End"), "print");
});

test("missing and deleted photo assignments reopen the correct slot", () => {
  const slots = [{ id: "1" }, { id: "2" }];
  const shots = [{ id: "a" }, { id: "b" }];
  const assigned = { 1: "a", 2: "missing" };
  const progress = layoutProgress(slots, assigned, shots);
  assert.equal(progress.ready, false);
  assert.equal(progress.next.slot.id, "2");
  assert.deepEqual(galleryItems(shots, progress, "used"), [shots[0]]);
  assert.deepEqual(galleryItems(shots, progress, "unused"), [shots[1]]);
  assert.equal(layoutProgress(slots, { 1: "a", 2: "b" }, shots).ready, true);
  assert.equal(layoutProgress([], {}, shots).ready, false);
});

test("automatic print identity changes when a photo, template, or crop is edited", () => {
  const layout = { template: { orientation: "Portrait" }, shots: [{ id: "a" }], crops: [{ zoom: 1 }] };
  const before = layoutSignature("event", layout);
  assert.equal(layoutSignature("event", structuredClone(layout)), before);
  assert.notEqual(layoutSignature("event", { ...layout, shots: [{ id: "b" }] }), before);
  assert.notEqual(layoutSignature("event", { ...layout, crops: [{ zoom: 1.2 }] }), before);
  assert.notEqual(layoutSignature("event", { ...layout, template: { orientation: "Landscape" } }), before);
});

test("framed batches keep photo order and reject a partial layout", () => {
  assert.deepEqual(framedGroups(["a", "b", "c", "d"], 2), [["a", "b"], ["c", "d"]]);
  assert.throws(() => framedGroups(["a", "b", "c"], 2), /enough photos/);
});
test("favorites can be filtered without changing the event's capture order", () => {
  const shots = [{ id: "a", favorite: true }, { id: "b", favorite: false }, { id: "c", favorite: true }];
  assert.deepEqual(galleryItems(shots, layoutProgress([], {}, shots), "favorites").map(({ id }) => id), ["a", "c"]);
});

test("a dropped portrait photo keeps its aspect ratio and can extend past the page edge", () => {
  const paper = { width: 840, height: 594 };
  const points = { x: 0.01, y: 0.98 };
  const layer = favoritePlacement(points, { width: 600, height: 1000 }, paper);
  assert.equal(layer.positionSpace, "paper");
  assert.equal(layer.aboveArtwork, true);
  assert.ok(layer.x < 0 && layer.y + layer.height > 1);
  assert.ok(Math.abs((layer.width * paper.width) / (layer.height * paper.height) - 0.6) < 1e-8);
});
