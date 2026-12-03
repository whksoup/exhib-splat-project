import { describe, expect, it } from "vitest";
import { easedDistance, insideZone, parsePath, PathPlayer, serializePath, zoneExits } from "./path";

const square = {
  version: 1,
  id: "t",
  model: "M",
  metresPerUnit: 2,
  speed: 1,
  ease: 2,
  closed: true,
  points: [
    { at: [0, 1, 0], look: [1, 1, 0] },
    { at: [4, 1, 0], look: [4, 1, 1] },
    { at: [4, 1, 4], look: [3, 1, 4] },
    { at: [0, 1, 4], look: [0, 1, 3] },
  ],
};

describe("parsePath", () => {
  it("fills defaults and keeps points", () => {
    const p = parsePath({ points: [{ at: [0, 0, 0], look: [0, 0, -1] }, { at: [1, 0, 0], look: [1, 0, -1] }] });
    expect(p.closed).toBe(true);
    expect(p.speed).toBe(0.6);
    expect(p.metresPerUnit).toBe(1);
    expect(p.holdStart).toBe(0);
    expect(p.points).toHaveLength(2);
  });
  it("lists every problem", () => {
    expect(() => parsePath({ points: [{ at: [0, 0], look: [0, 0, 0] }], speed: -1 })).toThrow(/at least 2 points.*points\[0\]\.at.*speed/);
  });
  it("round-trips through serializePath", () => {
    const p = parsePath(square);
    expect(parsePath(JSON.parse(serializePath(p)))).toEqual(p);
  });
});

describe("easedDistance", () => {
  it("ramps up, cruises and ramps down to the full length", () => {
    const { total } = easedDistance(0, 10, 1, 2);
    expect(total).toBeCloseTo(12);
    expect(easedDistance(1, 10, 1, 2).d).toBeCloseTo(0.25);
    expect(easedDistance(6, 10, 1, 2).d).toBeCloseTo(5);
    expect(easedDistance(total, 10, 1, 2).d).toBe(10);
    // Monotonic.
    let last = -1;
    for (let t = 0; t <= total; t += 0.1) {
      const d = easedDistance(t, 10, 1, 2).d;
      expect(d).toBeGreaterThanOrEqual(last);
      last = d;
    }
  });
  it("shortens the ramp for a path shorter than one ramp", () => {
    const { total } = easedDistance(0, 1, 1, 5);
    expect(total).toBeCloseTo(2);
  });
});

describe("PathPlayer", () => {
  const player = new PathPlayer(parsePath(square));
  it("measures the closed loop in metres", () => {
    // A rounded square of side 4 units: a bit over 16 units, in metres x2.
    expect(player.lengthM).toBeGreaterThan(28);
    expect(player.lengthM).toBeLessThan(40);
  });
  it("passes through each waypoint with its own look target", () => {
    for (let i = 0; i < 4; i++) {
      const pose = player.poseAtU(player.uOfPoint(i));
      expect(pose.position.distanceTo({ x: square.points[i].at[0], y: 1, z: square.points[i].at[2] } as never)).toBeLessThan(1e-3);
      expect(pose.target.distanceTo({ x: square.points[i].look[0], y: 1, z: square.points[i].look[2] } as never)).toBeLessThan(1e-3);
    }
  });
  it("starts and ends at the first point of a closed loop, with holds", () => {
    const held = new PathPlayer(parsePath({ ...square, holdStart: 3, holdEnd: 2 }));
    expect(held.uAtTime(2)).toBe(0);
    expect(held.uAtTime(held.durationS)).toBe(1);
    expect(held.durationS).toBeCloseTo(3 + held.moveS + 2);
    expect(held.poseAtU(1).position.distanceTo(held.poseAtU(0).position)).toBeLessThan(1e-6);
  });
});

describe("zone", () => {
  const zone = {
    outer: [
      [-1, -1],
      [5, -1],
      [5, 5],
      [-1, 5],
    ] as [number, number][],
    holes: [
      [
        [1, 1],
        [3, 1],
        [3, 3],
        [1, 3],
      ] as [number, number][],
    ],
  };
  it("excludes holes", () => {
    expect(insideZone(zone, 0, 0)).toBe(true);
    expect(insideZone(zone, 2, 2)).toBe(false);
    expect(insideZone(zone, 6, 0)).toBe(false);
    expect(insideZone(undefined, 99, 99)).toBe(true);
  });
  it("finds where the camera leaves it", () => {
    expect(zoneExits(new PathPlayer(parsePath({ ...square, zone })))).toEqual([]);
    const tight = { ...zone, outer: zone.outer.map(([x, z]) => [x * 0.5, z * 0.5]) as [number, number][] };
    expect(zoneExits(new PathPlayer(parsePath({ ...square, zone: tight }))).length).toBeGreaterThan(0);
  });
});
