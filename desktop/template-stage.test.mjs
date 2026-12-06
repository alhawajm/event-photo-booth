import assert from "node:assert/strict";
import test from "node:test";

import {
  artworkViewport, drawPaperSlotRect, drawSlotRect, moveSlotRect, positionPrintMarginGuide, projectSlotRect, resizeSlotRect,
} from "./template-stage.mjs";

function close(actual, expected) {
  for (const key of Object.keys(expected)) {
    assert.ok(Math.abs(actual[key] - expected[key]) < 1e-8, key + ": " + actual[key] + " != " + expected[key]);
  }
}

test("moving a slot preserves its size even when constrained by the artwork edge", () => {
  const slot = { x: 0.2, y: 0.3, width: 0.4, height: 0.5 };
  close(moveSlotRect(slot, { x: 0.8, y: -0.9 }), { x: 0.6, y: 0, width: 0.4, height: 0.5 });
  assert.deepEqual(moveSlotRect(slot, { x: 0, y: 0 }), slot);
  assert.deepEqual(slot, { x: 0.2, y: 0.3, width: 0.4, height: 0.5 });
});

test("corner resize anchors the opposite corner and prevents turning inside out", () => {
  const slot = { x: 0.2, y: 0.25, width: 0.4, height: 0.5 };
  close(resizeSlotRect(slot, "nw", { x: 0.65, y: 0.5 }), { x: 0.58, y: 0.73, width: 0.02, height: 0.02 });
  close(resizeSlotRect(slot, "se", { x: 0.65, y: -0.7 }), { x: 0.2, y: 0.25, width: 0.8, height: 0.02 });
  close(resizeSlotRect(slot, "ne", { x: 0, y: 0 }), slot);
});

test("Fit letterboxing positions slots relative to artwork and Fill clips creation to visible artwork", () => {
  const paper = { width: 200, height: 300 };
  const fitted = { x: 0, y: 100, width: 200, height: 100 };
  const full = { x: 0, y: 0, width: 1, height: 1 };
  close(artworkViewport(fitted, paper), full);
  close(projectSlotRect(full, fitted, paper), { x: 0, y: 1 / 3, width: 1, height: 1 / 3 });

  const filled = { x: -100, y: 0, width: 400, height: 300 };
  const visible = artworkViewport(filled, paper);
  close(visible, { x: 0.25, y: 0, width: 0.5, height: 1 });
  const drawn = drawSlotRect({ x: 0.6, y: 0.8 }, { x: -0.5, y: 1.5 }, visible);
  close(drawn, { x: 0.25, y: 0.8, width: 0.35, height: 0.2 });
  close(projectSlotRect(drawn, filled, paper), { x: 0, y: 0.8, width: 0.7, height: 0.2 });
  // A pre-existing slot retains its unclipped geometry; the page clips its visible part.
  close(projectSlotRect({ x: 0.1, y: 0.2, width: 0.3, height: 0.4 }, filled, paper),
    { x: -0.3, y: 0.2, width: 0.6, height: 0.4 });
});

test("clicks, thin drags and drags initiated outside visible artwork create no new slot", () => {
  const visible = { x: 0.25, y: 0, width: 0.5, height: 1 };
  const start = { x: 0.3, y: 0.3 };
  assert.equal(drawSlotRect(start, start, visible), null);
  assert.equal(drawSlotRect(start, { x: 0.31, y: 0.7 }, visible), null);
  assert.equal(drawSlotRect({ x: 0.1, y: 0.3 }, { x: 0.6, y: 0.7 }, visible), null);
});

test("paper placements allow bleed, while movement and resize enforce their portable bounds", () => {
  const placement = drawPaperSlotRect({ x: 0.25, y: 0.5 }, { x: -0.125, y: 1.25 });
  assert.deepEqual(placement, { x: -0.125, y: 0.5, width: 0.375, height: 0.75, positionSpace: "paper" });
  close(moveSlotRect(placement, { x: -10, y: 10 }), { x: -2, y: 2, width: 0.375, height: 0.75 });
  close(resizeSlotRect(placement, "se", { x: 10, y: -10 }), { x: -0.125, y: 0.5, width: 3, height: 0.001 });
  assert.equal(drawPaperSlotRect({ x: 0.5, y: 0.5 }, { x: 0.5, y: 0.5 }), null);
  const art = { x: 0, y: 100, width: 200, height: 100 };
  const paper = { width: 200, height: 300 };
  close(projectSlotRect(placement, art, paper), { x: -0.125, y: 0.5, width: 0.375, height: 0.75 });
});

test("resizing a rotated paper placement follows the visual axes and anchors the opposite corner", () => {
  const rect = { x: 0.1, y: 0.2, width: 0.4, height: 0.3, rotation: 90, positionSpace: "paper" };
  const resized = resizeSlotRect(rect, "se", { x: -0.1, y: 0.1 }, { width: 400, height: 600 });
  close(resized, { x: -0.025, y: 0.21666666666666667, width: 0.55, height: 0.36666666666666664, rotation: 90 });
});

test("the default margin guide is approximate, while verified asymmetric margins are positioned in paper units", () => {
  const guide = {
    style: {}, dataset: {}, attributes: {},
    setAttribute(name, value) { this.attributes[name] = value; },
  };
  const paper = { width: 432, height: 288 };
  const approximate = positionPrintMarginGuide(guide, paper);
  close(approximate, { x: 18 / 432, y: 18 / 288, width: 396 / 432, height: 252 / 288 });
  assert.equal(guide.dataset.verified, "false");
  assert.match(guide.textContent, /Approx/);

  const exact = positionPrintMarginGuide(guide, paper, { left: 9, right: 27, top: 12, bottom: 24, verified: true });
  close(exact, { x: 9 / 432, y: 12 / 288, width: 396 / 432, height: 252 / 288 });
  assert.equal(guide.dataset.verified, "true");
  assert.equal(guide.textContent, "Printer's printable area");
  assert.equal(positionPrintMarginGuide(guide, null), null);
  assert.equal(guide.hidden, true);
});
