import { describe, expect, it } from "vitest";
import { LevelLayer } from "./fineDensity";
import { DotsLayer } from "./finePulse";

// A GSL 1.4.0 SogStreamScheduler, reduced to what the layers touch. Two leaves, three levels each.
function fakeStream() {
  const lods = new Float64Array([
    0, 0, 0, 100, 1, 1, 0, 30, 2, 2, 0, 10, // leaf 0: L0 file 0, L1 file 1, L2 file 2
    0, 0, 100, 100, 1, 1, 30, 30, 2, 2, 10, 10, // leaf 1
  ]);
  const internals = {
    loader: { selectLod: async (_r: unknown) => new Uint32Array([0, 2, 1, 2]) },
    lastRequestedKey: "old",
    lodLeaves: new Map(),
    manifest: { leafOffsets: new Uint32Array([0, 3, 6]), lods },
    chunks: [],
    leaves: new Map(),
    fadeDurationMs: 0,
    // GSL already accepted a stock selection (ordinal 2 = L2) before the layer took over.
    selection: new Uint32Array([0, 2, 1, 2]),
    initialized: Promise.resolve(),
  };
  return internals;
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("helper layers taking over a stream that already selected", () => {
  it("LevelLayer drops GSL's earlier selection, whose ordinals index the old lists", async () => {
    const s = fakeStream();
    const layer = new LevelLayer(s as never, 1);
    await settle();
    expect(layer.ready).toBe(true);
    expect(s.lodLeaves.get(0).lods).toHaveLength(1);
    expect(s.selection).toHaveLength(0);
    expect(s.lastRequestedKey).toBe("");
    expect(await s.loader.selectLod({})).toHaveLength(0);
  });

  it("DotsLayer drops it too", async () => {
    const s = fakeStream();
    new DotsLayer(s as never, () => undefined, 1, 1);
    await settle();
    expect(s.lodLeaves.get(1).lods).toHaveLength(1);
    expect(s.selection).toHaveLength(0);
  });
});
