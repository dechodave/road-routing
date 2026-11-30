import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { beforeAll, describe, expect, it } from "vitest";

import { buildAdjacency, parseRoadGraph, type RoadGraph } from "./loadRoadGraph";
import { edgeCategories } from "./networkData";
import { DEFAULT_ROUTING_COSTS, resolveSpeeds, Router, urbanSpeedFactorFor } from "./routing";
import { CATEGORY_ORDER, DEFAULT_SPEEDS_KPH, SPEED_ORDER } from "./roadStyle";

const MANIFEST = new URL("../../public/data/roads.bin.parts.json", import.meta.url);

function loadGraph(): RoadGraph {
  const manifest = JSON.parse(readFileSync(fileURLToPath(MANIFEST), "utf8"));
  const stored = Buffer.concat(
    manifest.parts.map((part: string) => readFileSync(fileURLToPath(new URL(part, MANIFEST)))),
  );
  const bytes = manifest.encoding === "gzip" ? gunzipSync(stored) : stored;
  return parseRoadGraph(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
  );
}

const PLACES = {
  paris: [2.3522, 48.8566],
  berlin: [13.405, 52.52],
  madrid: [-3.7038, 40.4168],
  milan: [9.19, 45.4642],
  lisbon: [-9.1393, 38.7223],
  helsinki: [24.9384, 60.1699],
} as const;

describe("Router", () => {
  let graph: RoadGraph;
  let router: Router;

  beforeAll(() => {
    graph = loadGraph();
    router = new Router(graph);
  });

  const snap = (place: keyof typeof PLACES) => {
    const [lon, lat] = PLACES[place];
    const point = router.nearestNode(lon, lat);
    expect(point, `${place} should snap to a junction`).not.toBeNull();
    return point!;
  };

  it("snaps a click to a nearby junction", () => {
    for (const place of Object.keys(PLACES) as Array<keyof typeof PLACES>) {
      const point = snap(place);
      // A z9 extract thins the network, so a city centre can be a few km from a junction.
      expect(point.snapMetres, `${place} snap distance`).toBeLessThan(20_000);
      expect(point.node).toBeLessThan(graph.nodeCount);
    }
  });

  it("returns a connected path with consistent totals", () => {
    const route = router.route(snap("paris").node, snap("milan").node);
    expect(route).not.toBeNull();

    expect(route!.edges.length).toBe(route!.nodes.length - 1);
    expect(route!.path.length).toBe(route!.nodes.length);

    // Every consecutive pair must actually be joined by the edge the route claims.
    let metres = 0;
    for (let i = 0; i < route!.edges.length; i++) {
      const edge = route!.edges[i];
      const u = graph.edgeU[edge];
      const v = graph.edgeV[edge];
      const a = route!.nodes[i];
      const b = route!.nodes[i + 1];
      expect((u === a && v === b) || (u === b && v === a)).toBe(true);
      metres += graph.edgeLength[edge];
    }
    expect(route!.metres).toBeCloseTo(metres, 0);

    // Paris -> Milan is ~850 km by road; allow for the extract's simplification.
    expect(route!.metres / 1000).toBeGreaterThan(600);
    expect(route!.metres / 1000).toBeLessThan(1400);
    // And the time has to be consistent with the speeds it was priced at.
    const impliedKph = route!.metres / 1000 / (route!.seconds / 3600);
    expect(impliedKph).toBeGreaterThan(DEFAULT_SPEEDS_KPH.minor);
    expect(impliedKph).toBeLessThanOrEqual(DEFAULT_SPEEDS_KPH.motorway);
  });

  it("finds the same route as Dijkstra, i.e. the heuristic stays admissible", () => {
    const from = snap("paris").node;
    const to = snap("berlin").node;
    const withHeuristic = router.route(from, to);
    const exhaustive = router.route(from, to, { useHeuristic: false });

    expect(withHeuristic).not.toBeNull();
    expect(exhaustive).not.toBeNull();
    // Same cost (the path itself may differ between equally fast alternatives).
    expect(withHeuristic!.seconds).toBeCloseTo(exhaustive!.seconds, 1);
    // ... and A* should have looked at a lot less of the graph to get there.
    expect(withHeuristic!.expanded).toBeLessThan(exhaustive!.expanded);
  });

  it("routes across the whole extract inside a sensible time budget", () => {
    const route = router.route(snap("lisbon").node, snap("helsinki").node);
    expect(route).not.toBeNull();
    expect(route!.metres / 1000).toBeGreaterThan(3000);
    // The search runs on the main thread, so a worst-case pair has to stay interactive.
    expect(route!.millis).toBeLessThan(4000);
  });

  it("avoids a category that has been slowed down", () => {
    const categories = edgeCategories(graph);
    const motorwayIndex = CATEGORY_ORDER.indexOf("motorway");
    const countMotorway = (edges: Uint32Array) =>
      [...edges].filter((e) => categories[e] === motorwayIndex).length;

    const from = snap("paris").node;
    const to = snap("berlin").node;
    const fast = router.route(from, to)!;

    router.setSpeeds({ ...DEFAULT_SPEEDS_KPH, motorway: 5 });
    const slow = router.route(from, to)!;
    router.setSpeeds(DEFAULT_SPEEDS_KPH);

    expect(countMotorway(fast.edges)).toBeGreaterThan(0);
    expect(countMotorway(slow.edges)).toBeLessThan(countMotorway(fast.edges));
  });

  it("charges the junction penalty, and only at real junctions", () => {
    const { adjStart, adjNode } = buildAdjacency(graph);
    // Segments meeting at a node, not counting a loop back to the node itself.
    const degree = (node: number) => {
      let d = 0;
      for (let i = adjStart[node]; i < adjStart[node + 1]; i++) if (adjNode[i] !== node) d++;
      return d;
    };
    const route = router.route(snap("paris").node, snap("milan").node)!;

    // Only nodes where three or more segments meet are junctions; a degree-2 node is just
    // a point where a road was split and must cost nothing. (This extract is already
    // junction-collapsed, so in practice almost every through node qualifies.)
    let expected = 0;
    let uncharged = 0;
    for (let i = 1; i < route.nodes.length - 1; i++) {
      const node = route.nodes[i];
      if (degree(node) >= 3) expected++;
      else uncharged++;
    }
    expect(expected + uncharged).toBe(route.nodes.length - 2);
    expect(route.junctions).toBe(expected);
    expect(route.junctionSeconds).toBeCloseTo(
      route.junctions * DEFAULT_ROUTING_COSTS.junctionPenaltySeconds,
      5,
    );

    // The reported time is the segments plus those junctions, and nothing else.
    let edgeSeconds = 0;
    for (const edge of route.edges) edgeSeconds += router.secondsForEdge(edge);
    expect(route.seconds).toBeCloseTo(edgeSeconds + route.junctionSeconds, 1);
  });

  it("prefers through-roads when junctions are expensive", () => {
    const from = snap("paris").node;
    const to = snap("milan").node;

    router.setSpeeds(DEFAULT_SPEEDS_KPH, { ...DEFAULT_ROUTING_COSTS, junctionPenaltySeconds: 0 });
    const free = router.route(from, to)!;
    router.setSpeeds(DEFAULT_SPEEDS_KPH, { ...DEFAULT_ROUTING_COSTS, junctionPenaltySeconds: 60 });
    const expensive = router.route(from, to)!;
    router.setSpeeds(DEFAULT_SPEEDS_KPH, DEFAULT_ROUTING_COSTS);

    expect(expensive.junctions).toBeLessThan(free.junctions);
  });

  it("slows down short segments of the ordinary street network only", () => {
    const categories = edgeCategories(graph);
    const index = (name: string) => CATEGORY_ORDER.indexOf(name as never);
    const find = (category: string, predicate: (metres: number) => boolean) => {
      const wanted = index(category);
      for (let e = 0; e < graph.edgeCount; e++) {
        if (categories[e] === wanted && predicate(graph.edgeLength[e])) return e;
      }
      return -1;
    };
    const { urbanEdgeMetres, urbanFreeFlowMetres, urbanSpeedFactor } = DEFAULT_ROUTING_COSTS;
    const unslowed = (edge: number, kph: number) => graph.edgeLength[edge] / (kph / 3.6);

    const shortSecondary = find("secondary", (m) => m > 0 && m < urbanEdgeMetres);
    expect(shortSecondary).toBeGreaterThanOrEqual(0);
    expect(router.secondsForEdge(shortSecondary)).toBeCloseTo(
      unslowed(shortSecondary, DEFAULT_SPEEDS_KPH.secondary * urbanSpeedFactor),
      3,
    );

    // One on the ramp is priced somewhere between slowed and free-flowing.
    const rampSecondary = find(
      "secondary",
      (m) => m > urbanEdgeMetres && m < urbanFreeFlowMetres,
    );
    expect(rampSecondary).toBeGreaterThanOrEqual(0);
    const rampFactor = urbanSpeedFactorFor(graph.edgeLength[rampSecondary], DEFAULT_ROUTING_COSTS);
    expect(rampFactor).toBeGreaterThan(urbanSpeedFactor);
    expect(rampFactor).toBeLessThan(1);
    expect(router.secondsForEdge(rampSecondary)).toBeCloseTo(
      unslowed(rampSecondary, DEFAULT_SPEEDS_KPH.secondary * rampFactor),
      3,
    );

    // A long one of the same class is priced at the plain speed.
    const longSecondary = find("secondary", (m) => m > urbanFreeFlowMetres);
    expect(router.secondsForEdge(longSecondary)).toBeCloseTo(
      unslowed(longSecondary, DEFAULT_SPEEDS_KPH.secondary),
      3,
    );

    // Motorways and slip roads come out short around interchanges without a town being
    // anywhere near, so they are left alone.
    for (const category of ["motorway", "link"] as const) {
      const edge = find(category, (m) => m > 0 && m < urbanEdgeMetres);
      if (edge < 0) continue;
      expect(router.secondsForEdge(edge)).toBeCloseTo(
        unslowed(edge, DEFAULT_SPEEDS_KPH[category]),
        3,
      );
    }
  });

  it("ramps the urban slowdown instead of stepping off a cliff", () => {
    const costs = DEFAULT_ROUTING_COSTS;
    const { urbanEdgeMetres: urban, urbanFreeFlowMetres: free, urbanSpeedFactor } = costs;

    // The ends of the ramp.
    expect(urbanSpeedFactorFor(0, costs)).toBe(urbanSpeedFactor);
    expect(urbanSpeedFactorFor(urban, costs)).toBe(urbanSpeedFactor);
    expect(urbanSpeedFactorFor(free, costs)).toBe(1);
    expect(urbanSpeedFactorFor(free + 1000, costs)).toBe(1);

    // Halfway along it, halfway between the two speeds.
    expect(urbanSpeedFactorFor((urban + free) / 2, costs)).toBeCloseTo(
      (urbanSpeedFactor + 1) / 2,
      6,
    );

    // Monotonic, and continuous at the point that used to be a 43% step.
    expect(urbanSpeedFactorFor(urban + 1, costs) - urbanSpeedFactorFor(urban, costs))
      .toBeLessThan(0.01);
    let previous = 0;
    for (let metres = 0; metres <= free + 100; metres += 25) {
      const factor = urbanSpeedFactorFor(metres, costs);
      expect(factor).toBeGreaterThanOrEqual(previous);
      previous = factor;
    }

    // A factor of 1 switches the whole thing off.
    expect(urbanSpeedFactorFor(10, { ...costs, urbanSpeedFactor: 1 })).toBe(1);
  });

  it("prices timetabled ferries at their crossing time, not the ferry speed", () => {
    const timed = graph.ferries.filter((f) => f.minutes !== undefined);
    expect(timed.length).toBeGreaterThan(0);
    for (const f of timed) {
      expect(router.secondsForEdge(f.edge)).toBeCloseTo(f.minutes! * 60, 3);
    }
    // The ferry speed is no longer what decides them...
    router.setSpeeds({ ...DEFAULT_SPEEDS_KPH, ferry: 5 });
    for (const f of timed) expect(router.secondsForEdge(f.edge)).toBeCloseTo(f.minutes! * 60, 3);
    // ... but zero still switches them off.
    router.setSpeeds({ ...DEFAULT_SPEEDS_KPH, ferry: 0 });
    for (const f of timed) expect(router.secondsForEdge(f.edge)).toBe(Infinity);
    router.setSpeeds(DEFAULT_SPEEDS_KPH);
  });

  it("keeps the heuristic admissible when a timetabled crossing beats every road", () => {
    // Slow every road right down: the Channel Tunnel (~88 km/h) is now far faster than
    // anything in the table, and the heuristic has to allow for it or it overestimates.
    const slow = Object.fromEntries(
      Object.keys(DEFAULT_SPEEDS_KPH).map((k) => [k, 20]),
    ) as typeof DEFAULT_SPEEDS_KPH;
    router.setSpeeds(slow);
    expect(router.fastestMetresPerSecond).toBeGreaterThan(20 / 3.6);
    const london = router.nearestNode(-0.1276, 51.5072)!.node;
    const paris = snap("paris").node;
    const withHeuristic = router.route(london, paris)!;
    const exhaustive = router.route(london, paris, { useHeuristic: false })!;
    router.setSpeeds(DEFAULT_SPEEDS_KPH);
    expect(withHeuristic.seconds).toBeCloseTo(exhaustive.seconds, 1);
  });

  it("treats a speed of zero as impassable", () => {
    // Ferries are the only way onto an island, so switching them off has to be visible
    // somewhere: at minimum, no route may use a ferry edge.
    const categories = edgeCategories(graph);
    const ferryIndex = CATEGORY_ORDER.indexOf("ferry");

    router.setSpeeds({ ...DEFAULT_SPEEDS_KPH, ferry: 0 });
    const route = router.route(snap("madrid").node, snap("berlin").node);
    router.setSpeeds(DEFAULT_SPEEDS_KPH);

    expect(route).not.toBeNull();
    expect([...route!.edges].some((e) => categories[e] === ferryIndex)).toBe(false);
  });
});

describe("resolveSpeeds", () => {
  it("falls back to the defaults when nothing is bound", () => {
    expect(resolveSpeeds(null, SPEED_ORDER).speeds).toEqual(DEFAULT_SPEEDS_KPH);
    expect(resolveSpeeds(undefined, SPEED_ORDER).overridden).toEqual([]);
  });

  it("reads the array positionally, in SPEED_ORDER", () => {
    const { speeds, overridden } = resolveSpeeds([130, 100], SPEED_ORDER);
    expect(speeds.motorway).toBe(130);
    expect(speeds.trunk).toBe(100);
    // Unlisted categories keep their defaults.
    expect(speeds.primary).toBe(DEFAULT_SPEEDS_KPH.primary);
    expect(overridden).toEqual(["motorway", "trunk"]);
  });

  it("keeps zero but ignores rubbish", () => {
    const { speeds } = resolveSpeeds([0, -5, Number.NaN], SPEED_ORDER);
    expect(speeds.motorway).toBe(0);
    expect(speeds.trunk).toBe(DEFAULT_SPEEDS_KPH.trunk);
    expect(speeds.primary).toBe(DEFAULT_SPEEDS_KPH.primary);
  });
});
