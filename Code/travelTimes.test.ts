import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { beforeAll, describe, expect, it } from "vitest";

import { createRoadContext, estimateArrival } from "../reachabilityMirror";
import { parseRoadGraph, type RoadGraph } from "./loadRoadGraph";
import { Router } from "./routing";

const MANIFEST = new URL("../../public/data/roads.bin.parts.json", import.meta.url);

function loadGraph(): RoadGraph {
  const manifest = JSON.parse(readFileSync(fileURLToPath(MANIFEST), "utf8"));
  const stored = Buffer.concat(
    manifest.parts.map((part: string) => readFileSync(fileURLToPath(new URL(part, MANIFEST)))),
  );
  const bytes = manifest.encoding === "gzip" ? gunzipSync(stored) : stored;
  return parseRoadGraph(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
}

const WARSAW: [number, number] = [21.0122, 52.2297];
const ORIGINS: Record<string, [number, number]> = {
  paris: [2.3522, 48.8566],
  berlin: [13.405, 52.52],
  milan: [9.19, 45.4642],
  madrid: [-3.7038, 40.4168],
  helsinki: [24.9384, 60.1699], // via ferry
};

describe("Router one-to-many travel times (mirrors the reachability functions)", () => {
  let router: Router;

  beforeAll(() => {
    router = new Router(loadGraph());
  });

  it("grid snapping finds the same junction as the linear scan", () => {
    for (const [lon, lat] of [...Object.values(ORIGINS), WARSAW]) {
      const grid = router.nearestNodeWithin(lon, lat, 25_000);
      const linear = router.nearestNode(lon, lat);
      expect(grid?.node).toBe(linear?.node);
    }
  });

  it("returns null when no road is within the limit (open sea)", () => {
    expect(router.nearestNodeWithin(-20, 45, 25_000)).toBeNull();
  });

  it("matches point-to-point A* in seconds and metres for every origin", () => {
    const destination = router.nearestNodeWithin(WARSAW[0], WARSAW[1], 25_000)!.node;
    const times = router.travelTimesFrom(destination);
    for (const [lon, lat] of Object.values(ORIGINS)) {
      const origin = router.nearestNodeWithin(lon, lat, 25_000)!.node;
      const route = router.route(origin, destination)!;
      expect(times.secondsTo(origin)).toBeCloseTo(route.seconds, 0);
      expect(times.metresTo(origin) / route.metres).toBeCloseTo(1, 3);
    }
  });

  it("stops at maxSeconds", () => {
    const destination = router.nearestNodeWithin(WARSAW[0], WARSAW[1], 25_000)!.node;
    const bounded = router.travelTimesFrom(destination, 3 * 3600);
    const paris = router.nearestNodeWithin(...ORIGINS.paris!, 25_000)!.node;
    expect(bounded.secondsTo(paris)).toBe(Infinity);
  });

  it("road-routes Land ETAs and leaves Air on the straight line", () => {
    const road = createRoadContext(router, WARSAW)!;
    const land = estimateArrival(ORIGINS.paris!, "Tier 0", "Land", WARSAW, road)!;
    expect(land.routeMethod).toBe("road");
    expect(land.seaCrossingDays).toBe(0);
    expect(land.routeDistanceKm).toBeGreaterThan(land.distanceKm);
    expect(land.etaDays).toBeCloseTo(2 + land.transitDays, 6);
    const air = estimateArrival(ORIGINS.paris!, "Tier 0", "Air", WARSAW, road)!;
    expect(air.routeMethod).toBe("straightLine");
  });

  it("falls back to straight line for Land units far from any road", () => {
    const road = createRoadContext(router, WARSAW)!;
    const offshore = estimateArrival([-20, 45], "Tier 0", "Land", WARSAW, road)!;
    expect(offshore.routeMethod).toBe("straightLine");
  });

  it("estimates 14k Land units against one destination quickly", () => {
    const started = performance.now();
    const road = createRoadContext(router, WARSAW)!;
    for (let i = 0; i < 14_000; i++) {
      estimateArrival([-10 + ((i * 37) % 400) / 10, 36 + ((i * 53) % 300) / 10], "Tier 1", "Land", WARSAW, road);
    }
    expect(performance.now() - started).toBeLessThan(10_000);
  });
});
