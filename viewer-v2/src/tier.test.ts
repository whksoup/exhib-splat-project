import { describe, expect, it } from "vitest";
import { FrameGovernor, guessTier, p90, TIERS } from "./tier";

describe("guessTier", () => {
  it.each([
    ["ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)", "low"],
    ["ANGLE (AMD, AMD Radeon(TM) Graphics Direct3D11)", "low"],
    ["ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Laptop GPU Direct3D11)", "mid"],
    ["ANGLE (NVIDIA, NVIDIA GeForce GTX 1650 Direct3D11)", "mid"],
    ["ANGLE (NVIDIA, NVIDIA GeForce RTX 5080 Direct3D11)", "high"],
    ["WebGPU: nvidia blackwell", "mid"],
    ["WebGPU", "mid"],
  ])("%s -> %s", (gpu, tier) => expect(guessTier(gpu).tier).toBe(tier));

  it("marks hidden models as unsure", () => {
    expect(guessTier("WebGPU: nvidia blackwell").sure).toBe(false);
    expect(guessTier("NVIDIA GeForce RTX 3060").sure).toBe(true);
  });
});

describe("FrameGovernor", () => {
  /** Feed `seconds` of frames at `ms` each; return the steps taken. */
  function run(g: FrameGovernor, start: number, seconds: number, ms: number) {
    const steps = [];
    for (let t = start; t < start + seconds * 1000; t += ms) {
      const s = g.sample(t, ms);
      if (s) steps.push(s);
    }
    return steps;
  }

  it("p90", () => expect(p90([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])).toBe(10));

  it("caps the start budget at the tier", () => {
    expect(new FrameGovernor(TIERS.mid, 16_300_000).state.budget).toBe(5_000_000);
    expect(new FrameGovernor(TIERS.high, 9_900_000).state.budget).toBe(9_900_000);
  });

  it("steps budget down, then resolution, never below the floor", () => {
    const g = new FrameGovernor(TIERS.mid, 16_300_000);
    run(g, 0, 60, 50);
    expect(g.state.budget).toBe(TIERS.mid.minBudget);
    expect(g.state.scale).toBeCloseTo(TIERS.mid.minScale);
  });

  it("climbs back with headroom, to the ceiling when the tier was a guess", () => {
    const g = new FrameGovernor(TIERS.mid, 16_300_000, TIERS.high);
    run(g, 0, 120, 5);
    expect(g.state.budget).toBe(16_300_000);
    const sure = new FrameGovernor(TIERS.mid, 16_300_000);
    run(sure, 0, 120, 5);
    expect(sure.state.budget).toBe(5_000_000);
  });

  it("holds steady inside the band", () => {
    const g = new FrameGovernor(TIERS.mid, 16_300_000);
    expect(run(g, 0, 30, 20)).toHaveLength(0);
  });
});
