/**
 * Fastest-path routing over the road graph.
 *
 * A* with a binary heap, run on the main thread. The graph is ~1.5 M junctions and
 * ~2.25 M segments, which is small enough that the search finishes in well under a second
 * when the heuristic is doing its job — see routing.test.ts, which routes across the
 * extract and asserts a time budget.
 *
 * Everything is held in typed arrays that are allocated once per Router and reused by
 * every query: the alternative, allocating ~20 MB per click, is both slower and visible
 * as GC pauses in a widget this size.
 */

import { buildAdjacency, type RoadGraph } from "./loadRoadGraph";
import { edgeCategories } from "./networkData";
import { CATEGORY_ORDER, DEFAULT_SPEEDS_KPH, type RoadCategory } from "./roadStyle";

export type SpeedTable = Record<RoadCategory, number>;

/** Everything other than the speed table that shapes what "fastest" means. */
export interface RoutingCosts {
  /**
   * Seconds added for every junction the route passes through, standing in for traffic
   * lights, roundabouts, priority and turning. This is what makes a route prefer a
   * through-road over a shortcut that strings together a dozen side streets.
   */
  junctionPenaltySeconds: number;
  /**
   * At or below this length a segment is treated as fully built-up: closely spaced
   * junctions are what a town looks like in this data, so it stands in for an urban-area
   * layer we do not have.
   */
  urbanEdgeMetres: number;
  /**
   * At or above this length a segment is treated as open road. Between the two the
   * slowdown is interpolated, so there is no cliff where one extra metre of segment is
   * worth 30% more speed.
   */
  urbanFreeFlowMetres: number;
  /** Speed multiplier applied at `urbanEdgeMetres` and below. 1 disables the slowdown. */
  urbanSpeedFactor: number;
}

export const DEFAULT_ROUTING_COSTS: RoutingCosts = {
  junctionPenaltySeconds: 5,
  urbanEdgeMetres: 300,
  urbanFreeFlowMetres: 600,
  urbanSpeedFactor: 0.7,
};

/**
 * Speed multiplier for a segment of this length: `urbanSpeedFactor` up to
 * `urbanEdgeMetres`, 1 from `urbanFreeFlowMetres`, linear in between.
 *
 * The ramp exists because a hard threshold made a 299 m segment 43% slower than a 301 m
 * one, which is a bigger difference than between a minor road and a motorway — an artefact
 * of where the extract happened to split a road, not of anything on the ground.
 */
export function urbanSpeedFactorFor(metres: number, costs: RoutingCosts): number {
  const factor = costs.urbanSpeedFactor;
  if (!(factor < 1)) return 1;
  const urban = Math.max(0, costs.urbanEdgeMetres);
  if (metres <= urban) return factor;
  const freeFlow = Math.max(urban, costs.urbanFreeFlowMetres);
  if (metres >= freeFlow) return 1;
  // freeFlow > urban is guaranteed here, since metres sits strictly between them.
  return factor + ((metres - urban) / (freeFlow - urban)) * (1 - factor);
}

/**
 * Only the ordinary street network is slowed down when its segments are short.
 *
 * The reasoning behind the urban proxy — "short gaps between junctions mean a built-up
 * area" — does not hold for the other categories, and applying it there would be a
 * systematic bias rather than a model of anything: slip roads (`link`) are short by
 * definition, motorway and trunk segments come out short around interchanges without a
 * town being involved, and a short ferry hop is still a boat.
 */
const URBAN_CATEGORIES: readonly RoadCategory[] = ["primary", "secondary", "tertiary", "minor"];

/**
 * A node is only charged the junction penalty if at least three segments meet there.
 * Loops (a segment that starts and ends at the same node) are not counted: they would
 * make a plain bend look like a junction. Version-3 files no longer contain them.
 *
 * A degree-2 node is not a junction, it is a vertex where a road happens to have been
 * split, and charging it would penalise a road for being drawn in more pieces. This
 * extract is already junction-collapsed — only ~13 k of its 1.5 M nodes are degree 2, so
 * the rule changes little here — but it keeps the penalty meaning "junction" rather than
 * "vertex" if the extract is ever rebuilt with geometry retained.
 */
const JUNCTION_MIN_DEGREE = 3;

/** Mean metres per degree of latitude. Good to ~0.5% anywhere in the extract. */
const METRES_PER_DEGREE = 111_320;

/**
 * The heuristic is deliberately shaded down by 3%.
 *
 * A* only returns the fastest route while the heuristic never *over*estimates the
 * remaining time. The flat-earth approximation below can exceed the true great-circle
 * distance by a couple of percent over a long, high-latitude leg, so it is scaled back to
 * stay admissible. The cost is a slightly wider search, which is much cheaper than
 * silently returning a route that is not actually the fastest.
 */
const HEURISTIC_SAFETY = 0.97;

/** Spatial grid cell size for `nearestNodeWithin`, in degrees (~5.5 km north–south). */
const GRID_CELL_DEGREES = 0.05;

/** CSR spatial grid over routable nodes: nodes in cell c are nodes[start[c] .. start[c+1]). */
interface SpatialGrid {
  minLon: number;
  minLat: number;
  cols: number;
  rows: number;
  start: Uint32Array;
  nodes: Uint32Array;
}

/** One-to-many road times to a single origin junction (see `Router.travelTimesFrom`). */
export interface TravelTimes {
  origin: number;
  /** Road seconds from `node` to the origin, as `route(node, origin).seconds`; Infinity if not reached. */
  secondsTo(node: number): number;
  /** Road metres along that route; Infinity if not reached. */
  metresTo(node: number): number;
  settled: number;
  millis: number;
}

export interface SnappedPoint {
  /** Graph node the click was snapped to. */
  node: number;
  /** Position of that node. */
  lon: number;
  lat: number;
  /** How far the click was from it, in metres. */
  snapMetres: number;
}

export interface RouteResult {
  /** Junctions along the route, start first. */
  nodes: Uint32Array;
  /** Segments used; `edges.length === nodes.length - 1`. */
  edges: Uint32Array;
  /** `[lon, lat]` pairs for drawing. */
  path: Array<[number, number]>;
  /** Travel time: segment times plus the penalty for each junction passed through. */
  seconds: number;
  /** The junction-penalty share of `seconds`. */
  junctionSeconds: number;
  /** Junctions passed through, i.e. excluding the two endpoints. */
  junctions: number;
  /** Distance along the road, in metres. */
  metres: number;
  /** Junctions settled by the search — purely diagnostic. */
  expanded: number;
  /** Wall-clock time of the search. */
  millis: number;
}

/** Min-heap over (node, key) pairs. Duplicate entries are tolerated and skipped on pop. */
class MinHeap {
  private items: Uint32Array;
  // Float64 so one-to-many searches over thousands of kilometres order nodes exactly like the functions.
  private keys: Float64Array;
  private size = 0;

  constructor(capacity = 1 << 12) {
    this.items = new Uint32Array(capacity);
    this.keys = new Float64Array(capacity);
  }

  get length(): number {
    return this.size;
  }

  /** Smallest key; only meaningful while `length > 0`. */
  peekKey(): number {
    return this.keys[0];
  }

  clear(): void {
    this.size = 0;
  }

  push(item: number, key: number): void {
    if (this.size === this.items.length) this.grow();
    let i = this.size++;
    this.items[i] = item;
    this.keys[i] = key;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.keys[parent] <= this.keys[i]) break;
      this.swap(parent, i);
      i = parent;
    }
  }

  pop(): number {
    const top = this.items[0];
    this.size--;
    if (this.size > 0) {
      this.items[0] = this.items[this.size];
      this.keys[0] = this.keys[this.size];
      let i = 0;
      for (;;) {
        const left = 2 * i + 1;
        const right = left + 1;
        let smallest = i;
        if (left < this.size && this.keys[left] < this.keys[smallest]) smallest = left;
        if (right < this.size && this.keys[right] < this.keys[smallest]) smallest = right;
        if (smallest === i) break;
        this.swap(smallest, i);
        i = smallest;
      }
    }
    return top;
  }

  private swap(a: number, b: number): void {
    const item = this.items[a];
    this.items[a] = this.items[b];
    this.items[b] = item;
    const key = this.keys[a];
    this.keys[a] = this.keys[b];
    this.keys[b] = key;
  }

  private grow(): void {
    const items = new Uint32Array(this.items.length * 2);
    items.set(this.items);
    this.items = items;
    const keys = new Float64Array(this.keys.length * 2);
    keys.set(this.keys);
    this.keys = keys;
  }
}

export class Router {
  private readonly adjStart: Uint32Array;
  private readonly adjNode: Uint32Array;
  private readonly adjEdge: Uint32Array;
  private readonly categories: Uint8Array;
  /** Segments meeting at each node, not counting loops back to the same node. */
  private readonly degree: Uint32Array;

  /** Traversal time per edge; `Infinity` for categories that are switched off. */
  private readonly edgeSeconds: Float32Array;
  /** Seconds charged for passing through each node; 0 where fewer than 3 segments meet. */
  private readonly nodeSeconds: Float32Array;
  /** 1 where a junction has at least one traversable segment. */
  private readonly routable: Uint8Array;
  /** Fastest speed in the table, used by the heuristic. */
  private metresPerSecond = 1;
  private costs: RoutingCosts = DEFAULT_ROUTING_COSTS;

  private readonly gScore: Float32Array;
  private readonly prevNode: Int32Array;
  private readonly prevEdge: Int32Array;
  private readonly closed: Uint8Array;
  private readonly heap = new MinHeap();
  /** Built on first `nearestNodeWithin`; dropped by `setSpeeds` because routability can change. */
  private grid: SpatialGrid | undefined;

  constructor(
    private readonly graph: RoadGraph,
    speeds: SpeedTable = DEFAULT_SPEEDS_KPH,
    costs: RoutingCosts = DEFAULT_ROUTING_COSTS,
  ) {
    const adjacency = buildAdjacency(graph);
    this.adjStart = adjacency.adjStart;
    this.adjNode = adjacency.adjNode;
    this.adjEdge = adjacency.adjEdge;
    this.categories = edgeCategories(graph);
    this.degree = new Uint32Array(graph.nodeCount);
    for (let n = 0; n < graph.nodeCount; n++) {
      let d = 0;
      for (let i = this.adjStart[n]; i < this.adjStart[n + 1]; i++) {
        if (this.adjNode[i] !== n) d++;
      }
      this.degree[n] = d;
    }

    this.edgeSeconds = new Float32Array(graph.edgeCount);
    this.nodeSeconds = new Float32Array(graph.nodeCount);
    this.routable = new Uint8Array(graph.nodeCount);
    this.gScore = new Float32Array(graph.nodeCount);
    this.prevNode = new Int32Array(graph.nodeCount);
    this.prevEdge = new Int32Array(graph.nodeCount);
    this.closed = new Uint8Array(graph.nodeCount);

    this.setSpeeds(speeds, costs);
  }

  /**
   * Re-price every edge and junction. A speed of zero or less makes that category
   * impassable, which is how a deployment switches ferries (or anything else) off.
   *
   * Ferries with a timetabled crossing time (the graph's ferry table) are priced at that
   * time rather than at the ferry speed: one speed cannot fit both a 35-minute Channel
   * Tunnel shuttle and a 7-hour North Sea crossing. The ferry speed still applies to any
   * ferry without a listed time, and setting it to 0 still switches all ferries off.
   */
  setSpeeds(speeds: SpeedTable, costs: RoutingCosts = this.costs): void {
    this.costs = costs;
    this.grid = undefined;

    const perCategory = CATEGORY_ORDER.map((category) => {
      const kph = speeds[category];
      return Number.isFinite(kph) && kph > 0 ? kph / 3.6 : 0;
    });
    // The heuristic divides by the fastest *unslowed* speed, so the urban factor below
    // can only ever make the real cost higher — which is the direction that keeps A*
    // admissible.
    this.metresPerSecond = Math.max(1, ...perCategory);

    const urban = CATEGORY_ORDER.map((category) => URBAN_CATEGORIES.includes(category));
    // Above this length nothing is slowed, so most segments skip the ramp entirely.
    const freeFlowMetres = costs.urbanSpeedFactor < 1
      ? Math.max(Math.max(0, costs.urbanEdgeMetres), costs.urbanFreeFlowMetres)
      : 0;

    const { edgeCount, edgeLength, edgeU, edgeV } = this.graph;
    const seconds = this.edgeSeconds;
    const categories = this.categories;
    const routable = this.routable;
    routable.fill(0);

    for (let e = 0; e < edgeCount; e++) {
      const category = categories[e];
      const speed = perCategory[category];
      if (speed === 0) {
        seconds[e] = Infinity;
        continue;
      }
      const metres = edgeLength[e];
      const slowed = urban[category] && metres < freeFlowMetres;
      seconds[e] = metres / (slowed ? speed * urbanSpeedFactorFor(metres, costs) : speed);
      routable[edgeU[e]] = 1;
      routable[edgeV[e]] = 1;
    }

    const ferryCategory = CATEGORY_ORDER.indexOf("ferry");
    for (const ferry of this.graph.ferries) {
      const e = ferry.edge;
      const minutes = ferry.minutes;
      if (minutes === undefined || !(minutes > 0)) continue;
      if (e < 0 || e >= edgeCount || categories[e] !== ferryCategory) continue;
      if (!(seconds[e] < Infinity)) continue; // ferries switched off
      seconds[e] = minutes * 60;
      // A timetabled crossing can beat every road speed in the table (the Channel Tunnel
      // averages ~88 km/h). The heuristic must assume the fastest way to cover distance,
      // so count it; edge length is never shorter than the straight line it covers.
      this.metresPerSecond = Math.max(this.metresPerSecond, edgeLength[e] / seconds[e]);
    }

    const penalty = Math.max(0, costs.junctionPenaltySeconds);
    const { degree, nodeSeconds } = this;
    for (let n = 0; n < this.graph.nodeCount; n++) {
      nodeSeconds[n] = degree[n] >= JUNCTION_MIN_DEGREE ? penalty : 0;
    }
  }

  /** Seconds to cross one segment, or `Infinity` when its category is switched off. */
  secondsForEdge(edge: number): number {
    return this.edgeSeconds[edge];
  }

  /** Fastest category speed in m/s (after any overrides). */
  get fastestMetresPerSecond(): number {
    return this.metresPerSecond;
  }

  /**
   * Nearest routable junction within `maxMetres`, via a lazily built spatial grid — use this instead of
   * `nearestNode` when snapping thousands of points (e.g. every unit for arrival estimates).
   */
  nearestNodeWithin(lon: number, lat: number, maxMetres: number): SnappedPoint | null {
    const grid = (this.grid ??= this.buildGrid());
    const { nodeXY } = this.graph;
    const cosLat = Math.cos((lat * Math.PI) / 180);
    const latRadius = maxMetres / METRES_PER_DEGREE;
    const lonRadius = latRadius / Math.max(cosLat, 0.01);
    const col0 = Math.max(0, Math.floor((lon - lonRadius - grid.minLon) / GRID_CELL_DEGREES));
    const col1 = Math.min(grid.cols - 1, Math.floor((lon + lonRadius - grid.minLon) / GRID_CELL_DEGREES));
    const row0 = Math.max(0, Math.floor((lat - latRadius - grid.minLat) / GRID_CELL_DEGREES));
    const row1 = Math.min(grid.rows - 1, Math.floor((lat + latRadius - grid.minLat) / GRID_CELL_DEGREES));

    let best = -1;
    let bestD2 = latRadius * latRadius;
    for (let row = row0; row <= row1; row++) {
      for (let col = col0; col <= col1; col++) {
        const cell = row * grid.cols + col;
        for (let i = grid.start[cell]; i < grid.start[cell + 1]; i++) {
          const n = grid.nodes[i];
          const dx = (nodeXY[2 * n] - lon) * cosLat;
          const dy = nodeXY[2 * n + 1] - lat;
          const d2 = dx * dx + dy * dy;
          if (d2 <= bestD2) {
            bestD2 = d2;
            best = n;
          }
        }
      }
    }
    if (best < 0) return null;
    return {
      node: best,
      lon: nodeXY[2 * best],
      lat: nodeXY[2 * best + 1],
      snapMetres: Math.sqrt(bestD2) * METRES_PER_DEGREE,
    };
  }

  private buildGrid(): SpatialGrid {
    const { nodeXY, nodeCount } = this.graph;
    const routable = this.routable;
    let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
    for (let n = 0; n < nodeCount; n++) {
      if (routable[n] === 0) continue;
      const lon = nodeXY[2 * n], lat = nodeXY[2 * n + 1];
      if (lon < minLon) minLon = lon;
      if (lon > maxLon) maxLon = lon;
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
    }
    if (!(minLon <= maxLon)) {
      return { minLon: 0, minLat: 0, cols: 1, rows: 1, start: new Uint32Array(2), nodes: new Uint32Array(0) };
    }
    const cols = Math.ceil((maxLon - minLon) / GRID_CELL_DEGREES) + 1;
    const rows = Math.ceil((maxLat - minLat) / GRID_CELL_DEGREES) + 1;
    const cellOf = new Int32Array(nodeCount).fill(-1);
    const start = new Uint32Array(cols * rows + 1);
    for (let n = 0; n < nodeCount; n++) {
      if (routable[n] === 0) continue;
      const cell =
        Math.floor((nodeXY[2 * n + 1] - minLat) / GRID_CELL_DEGREES) * cols +
        Math.floor((nodeXY[2 * n] - minLon) / GRID_CELL_DEGREES);
      cellOf[n] = cell;
      start[cell + 1]++;
    }
    for (let c = 0; c < cols * rows; c++) start[c + 1] += start[c];
    const fill = start.slice(0, cols * rows);
    const nodes = new Uint32Array(start[cols * rows]);
    for (let n = 0; n < nodeCount; n++) {
      const cell = cellOf[n];
      if (cell >= 0) nodes[fill[cell]++] = n;
    }
    return { minLon, minLat, cols, rows, start, nodes };
  }

  /**
   * Fastest road time from every junction to `origin` in one Dijkstra search (roads are two-way), for arrival
   * estimates of many units against one destination. `secondsTo(n)` equals `route(n, origin).seconds`; both
   * are Infinity where `n` is not connected to `origin` (or lies beyond `maxSeconds`).
   *
   * Mirrors RoadNetwork.travelTimesFrom in the functions repo, so the widget's ETAs match the reachability
   * verdict from findRoadReachableUnits. Uses its own double-precision buffers; `route()` state is untouched.
   */
  travelTimesFrom(origin: number, maxSeconds = Infinity): TravelTimes {
    const t0 = performance.now();
    const { nodeCount, edgeLength } = this.graph;
    const { adjStart, adjNode, adjEdge, edgeSeconds, nodeSeconds } = this;
    const g = new Float64Array(nodeCount).fill(Infinity);
    const metres = new Float64Array(nodeCount).fill(Infinity);
    const done = new Uint8Array(nodeCount);
    const heap = new MinHeap(1 << 16);

    const limit = maxSeconds + Math.max(0, this.costs.junctionPenaltySeconds);
    g[origin] = 0;
    metres[origin] = 0;
    heap.push(origin, 0);
    let settled = 0;
    while (heap.length > 0) {
      if (heap.peekKey() > limit) break;
      const n = heap.pop();
      if (done[n] === 1) continue;
      done[n] = 1;
      settled++;
      const gn = g[n];
      const dn = metres[n];
      for (let i = adjStart[n]; i < adjStart[n + 1]; i++) {
        const m = adjNode[i];
        if (done[m] === 1) continue;
        const edge = adjEdge[i];
        const cost = edgeSeconds[edge];
        if (!(cost < Infinity)) continue;
        // Arrival penalty, as in route(); removed again in secondsTo() for the unit's own start junction.
        const candidate = gn + cost + nodeSeconds[m];
        if (candidate < g[m]) {
          g[m] = candidate;
          metres[m] = dn + edgeLength[edge];
          heap.push(m, candidate);
        }
      }
    }
    return {
      origin,
      secondsTo: (node) => (node === origin ? 0 : done[node] === 1 ? g[node] - nodeSeconds[node] : Infinity),
      metresTo: (node) => (done[node] === 1 ? metres[node] : Infinity),
      settled,
      millis: performance.now() - t0,
    };
  }

  /**
   * Nearest junction to a clicked position.
   *
   * A linear scan over 1.5 M nodes is a couple of milliseconds — faster than building and
   * holding a spatial index that would only be used a handful of times per session.
   */
  nearestNode(lon: number, lat: number): SnappedPoint | null {
    const { nodeXY, nodeCount } = this.graph;
    const routable = this.routable;
    // Longitude degrees are shorter than latitude degrees away from the equator.
    const cosLat = Math.cos((lat * Math.PI) / 180);

    let best = -1;
    let bestD2 = Infinity;
    for (let n = 0; n < nodeCount; n++) {
      if (routable[n] === 0) continue;
      const dx = (nodeXY[2 * n] - lon) * cosLat;
      const dy = nodeXY[2 * n + 1] - lat;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestD2) {
        bestD2 = d2;
        best = n;
      }
    }
    if (best < 0) return null;
    return {
      node: best,
      lon: nodeXY[2 * best],
      lat: nodeXY[2 * best + 1],
      snapMetres: Math.sqrt(bestD2) * METRES_PER_DEGREE,
    };
  }

  /**
   * Fastest route between two junctions, or `null` when they are not connected.
   *
   * `useHeuristic: false` degrades the search to plain Dijkstra. That is only useful for
   * proving the heuristic admissible — routing.test.ts checks the two agree on cost — and
   * is far slower, since it settles every junction closer than the destination.
   */
  route(from: number, to: number, options: { useHeuristic?: boolean } = {}): RouteResult | null {
    const t0 = performance.now();
    const { nodeXY, nodeCount } = this.graph;
    if (from < 0 || to < 0 || from >= nodeCount || to >= nodeCount) return null;

    const { adjStart, adjNode, adjEdge, edgeSeconds, nodeSeconds } = this;
    const { gScore, prevNode, prevEdge, closed } = this;
    gScore.fill(Infinity);
    closed.fill(0);
    prevNode.fill(-1);
    prevEdge.fill(-1);
    this.heap.clear();

    const targetLon = nodeXY[2 * to];
    const targetLat = nodeXY[2 * to + 1];
    const cosLat = Math.cos((targetLat * Math.PI) / 180);
    const perSecond = this.metresPerSecond;
    const heuristic = options.useHeuristic === false
      ? () => 0
      : (n: number): number => {
        const dx = (nodeXY[2 * n] - targetLon) * cosLat;
        const dy = nodeXY[2 * n + 1] - targetLat;
        return (Math.sqrt(dx * dx + dy * dy) * METRES_PER_DEGREE * HEURISTIC_SAFETY) / perSecond;
      };

    gScore[from] = 0;
    this.heap.push(from, heuristic(from));

    let expanded = 0;
    while (this.heap.length > 0) {
      const n = this.heap.pop();
      if (closed[n] === 1) continue;
      closed[n] = 1;
      expanded++;
      if (n === to) break;

      const g = gScore[n];
      for (let i = adjStart[n]; i < adjStart[n + 1]; i++) {
        const edge = adjEdge[i];
        const cost = edgeSeconds[edge];
        if (!(cost < Infinity)) continue;
        const m = adjNode[i];
        if (closed[m] === 1) continue;
        // Charged on arrival, so every route to a given destination pays that last
        // junction exactly once — a constant that cannot change which route wins, and
        // which `reconstruct` leaves out of the reported total.
        const candidate = g + cost + nodeSeconds[m];
        if (candidate < gScore[m]) {
          gScore[m] = candidate;
          prevNode[m] = n;
          prevEdge[m] = edge;
          this.heap.push(m, candidate + heuristic(m));
        }
      }
    }

    if (closed[to] === 0) return null;
    return this.reconstruct(from, to, expanded, performance.now() - t0);
  }

  private reconstruct(
    from: number,
    to: number,
    expanded: number,
    millis: number,
  ): RouteResult {
    const { nodeXY, edgeLength } = this.graph;

    const nodesReversed: number[] = [to];
    const edgesReversed: number[] = [];
    for (let n = to; n !== from; ) {
      const edge = this.prevEdge[n];
      const previous = this.prevNode[n];
      if (previous < 0) break;
      edgesReversed.push(edge);
      nodesReversed.push(previous);
      n = previous;
    }

    const nodes = new Uint32Array(nodesReversed.length);
    const path: Array<[number, number]> = new Array(nodesReversed.length);
    for (let i = 0; i < nodesReversed.length; i++) {
      const node = nodesReversed[nodesReversed.length - 1 - i];
      nodes[i] = node;
      path[i] = [nodeXY[2 * node], nodeXY[2 * node + 1]];
    }

    // Totalled here in double precision rather than read off the float32 gScore, which
    // drifts by a few seconds over a route with thousands of segments.
    const edges = new Uint32Array(edgesReversed.length);
    let seconds = 0;
    let metres = 0;
    for (let i = 0; i < edgesReversed.length; i++) {
      const edge = edgesReversed[edgesReversed.length - 1 - i];
      edges[i] = edge;
      seconds += this.edgeSeconds[edge];
      metres += edgeLength[edge];
    }

    // Junctions *passed through*: the start and the destination are not driven through,
    // so neither is charged here. Counted from the degree rather than from a non-zero
    // penalty, so the count still reports honestly when the penalty is set to 0.
    const { degree } = this;
    let junctionSeconds = 0;
    let junctions = 0;
    for (let i = 1; i < nodes.length - 1; i++) {
      const node = nodes[i];
      if (degree[node] >= JUNCTION_MIN_DEGREE) junctions++;
      junctionSeconds += this.nodeSeconds[node];
    }

    return {
      nodes,
      edges,
      path,
      seconds: seconds + junctionSeconds,
      junctionSeconds,
      junctions,
      metres,
      expanded,
      millis,
    };
  }
}

/**
 * Resolve a positional speed array (a Workshop variable) against the defaults.
 *
 * Entries are read in `SPEED_ORDER`. Anything missing, non-numeric or negative falls back
 * to the default for that category; zero is kept, because zero means "do not route over
 * this category".
 */
export function resolveSpeeds(
  overrides: readonly number[] | null | undefined,
  order: readonly RoadCategory[],
  defaults: SpeedTable = DEFAULT_SPEEDS_KPH,
): { speeds: SpeedTable; overridden: RoadCategory[] } {
  const speeds = { ...defaults };
  const overridden: RoadCategory[] = [];
  if (overrides == null) return { speeds, overridden };

  order.forEach((category, index) => {
    const value = overrides[index];
    if (value == null || !Number.isFinite(value) || value < 0) return;
    speeds[category] = value;
    overridden.push(category);
  });
  return { speeds, overridden };
}
