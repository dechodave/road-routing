// Loader for the RGR1 road-graph binary written by pmtiles_road_graph.py.
//
// Version 3 stores one `edge_category` byte per edge plus a small ferry table in the
// header. Version 2 (dictionary-encoded kind / kind_detail / name / duration_min columns)
// is still read, so an app update does not have to ship with a new data file.
// Index/property arrays are zero-copy views into the fetched ArrayBuffer. Coordinates
// and lengths are stored compactly and decoded once in tight loops (a few ms for
// millions of points), so the public API is plain Float32Arrays.

import { fetchParts, isPartsManifestUrl } from "../map/parts.js";

type Index = Uint8Array | Uint16Array | Uint32Array;
type TypedArray = Index | Float32Array;
type PropValue = string | number | boolean;

/** A ferry or car-train edge with a known name and/or timetabled crossing time. */
export interface FerryCrossing {
  edge: number;
  name?: string;
  /** Crossing time in minutes, when known. */
  minutes?: number;
}

export interface RoadGraph {
  nodeCount: number;
  edgeCount: number;
  zoom: number;
  /** [lon0, lat0, lon1, lat1, ...] in degrees */
  nodeXY: Float32Array;
  edgeU: Index;
  edgeV: Index;
  /** metres along the road (±5 m, from 10 m storage units) */
  edgeLength: Float32Array;
  /** Edge i's shape is geomXY[2*geomStart[i] .. 2*geomStart[i+1]). Absent with --no-geometry. */
  geomStart?: Uint32Array;
  geomXY?: Float32Array;
  /**
   * Version 3: category of each edge, an index into `categoryNames` (the writer's order,
   * which is not necessarily the draw order — see edgeCategories() in networkData.ts).
   * Absent in version 2, where the category is derived from kind / kind_detail.
   */
  edgeCategory?: Uint8Array;
  categoryNames?: string[];
  /** Ferries with a name or crossing time; from the header (v3) or the prop columns (v2). */
  ferries: FerryCrossing[];
  /** Dictionary-encoded properties: codes[key][edge] → 0 = missing, else values[key][code-1] */
  propCodes: Record<string, Index>;
  propValues: Record<string, PropValue[]>;
  /** Convenience lookup, e.g. prop("kind_detail", i) */
  prop(key: string, edge: number): PropValue | undefined;
}

const VIEWS = {
  uint8: Uint8Array,
  uint16: Uint16Array,
  uint32: Uint32Array,
  float32: Float32Array,
} as const;

interface BufferInfo {
  dtype: keyof typeof VIEWS;
  offset: number;
  length: number;
}

/**
 * Reverse of encode_coords(): byte planes → zigzag deltas → running sum → degrees.
 * Layout: [x b0 plane][x b1][x b2][x b3][y b0][y b1][y b2][y b3], each `count` bytes.
 */
function decodeCoords(bytes: Uint8Array, count: number, scale: number): Float32Array {
  const out = new Float32Array(count * 2);
  for (let axis = 0; axis < 2; axis++) {
    const base = axis * 4 * count;
    const p0 = base, p1 = base + count, p2 = base + 2 * count, p3 = base + 3 * count;
    let acc = 0;
    for (let i = 0; i < count; i++) {
      const zz = (bytes[p0 + i] | (bytes[p1 + i] << 8) | (bytes[p2 + i] << 16) | (bytes[p3 + i] << 24)) >>> 0;
      acc += (zz >>> 1) ^ -(zz & 1);
      out[2 * i + axis] = acc / scale;
    }
  }
  return out;
}

export function parseRoadGraph(buf: ArrayBuffer): RoadGraph {
  const magic = new TextDecoder().decode(new Uint8Array(buf, 0, 4));
  if (magic !== "RGR1") throw new Error(`Not a road graph file (magic ${magic})`);

  const headerLen = new DataView(buf).getUint32(4, true);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, headerLen)));
  if (header.version !== 2 && header.version !== 3) {
    throw new Error(`Unsupported road graph version ${header.version}`);
  }
  const base: number = header.dataStart;

  /** Zero-copy view over one of the named buffers, or undefined if the file omits it. */
  const view = <T extends TypedArray>(name: string): T | undefined => {
    const b: BufferInfo | undefined = header.buffers[name];
    if (!b) return undefined;
    return new VIEWS[b.dtype](buf, base + b.offset, b.length) as T;
  };

  const required = <T extends TypedArray>(name: string): T => {
    const v = view<T>(name);
    if (v == null) throw new Error(`Road graph is missing the "${name}" buffer`);
    return v;
  };

  // lengths: uint16 × unit, with exact values for the few edges that overflow
  const lenUnits = required<Uint16Array>("edge_len");
  const edgeLength = new Float32Array(lenUnits.length);
  const unit: number = header.lengthUnitM;
  for (let i = 0; i < lenUnits.length; i++) edgeLength[i] = lenUnits[i] * unit;
  const ovIdx = view<Uint32Array>("edge_len_overflow_idx") ?? new Uint32Array(0);
  const ovVal = view<Float32Array>("edge_len_overflow_m") ?? new Float32Array(0);
  for (let k = 0; k < ovIdx.length; k++) edgeLength[ovIdx[k]] = ovVal[k];

  const scale: number = header.coordScale;
  const nodeXY = decodeCoords(required<Uint8Array>("node_xy"), header.nodeCount, scale);
  const geomXY = header.hasGeometry
    ? decodeCoords(required<Uint8Array>("geom_xy"), header.geomPointCount, scale)
    : undefined;

  const propValues: Record<string, PropValue[]> = header.props ?? {};
  const propCodes: Record<string, Index> = {};
  for (const key of Object.keys(propValues)) {
    propCodes[key] = required<Index>(`prop:${key}`);
  }
  const prop = (key: string, edge: number): PropValue | undefined => {
    const code = propCodes[key]?.[edge];
    return code ? propValues[key][code - 1] : undefined;
  };

  let edgeCategory: Uint8Array | undefined;
  let categoryNames: string[] | undefined;
  let ferries: FerryCrossing[];
  if (header.version === 3) {
    edgeCategory = required<Uint8Array>("edge_category");
    categoryNames = header.categories;
    ferries = header.ferries ?? [];
  } else {
    ferries = ferriesFromColumns(header.edgeCount, propCodes, prop);
  }

  return {
    nodeCount: header.nodeCount,
    edgeCount: header.edgeCount,
    zoom: header.zoom,
    nodeXY,
    edgeU: required<Index>("edge_u"),
    edgeV: required<Index>("edge_v"),
    edgeLength,
    geomStart: view<Uint32Array>("edge_geom_start"),
    geomXY,
    edgeCategory,
    categoryNames,
    ferries,
    propCodes,
    propValues,
    prop,
  };
}

/** Version 2: the ferry table is spread over the name / duration_min columns. */
function ferriesFromColumns(
  edgeCount: number,
  propCodes: Record<string, Index>,
  prop: (key: string, edge: number) => PropValue | undefined,
): FerryCrossing[] {
  const names = propCodes.name;
  const durations = propCodes.duration_min;
  if (!names && !durations) return [];
  const out: FerryCrossing[] = [];
  for (let e = 0; e < edgeCount; e++) {
    if (!(names?.[e]) && !(durations?.[e])) continue;
    if (prop("kind", e) !== "ferry") continue;
    const entry: FerryCrossing = { edge: e };
    const name = prop("name", e);
    if (typeof name === "string") entry.name = name;
    const minutes = Number(prop("duration_min", e));
    if (Number.isFinite(minutes) && minutes > 0) entry.minutes = minutes;
    out.push(entry);
  }
  return out;
}

/**
 * Fetch and parse the graph.
 *
 * `url` is either a `.parts.json` manifest (the file split across several parts, which
 * is how it ships in `public/data`) or a plain file. `onProgress` receives the bytes
 * downloaded so far and the total expected, both as *stored* — for the split graph that
 * is the gzipped size, so the counter stops at ~13.5 MB rather than 44 MB.
 */
export async function loadRoadGraph(
  url: string,
  options: {
    signal?: AbortSignal;
    onProgress?: (bytes: number, total?: number) => void;
  } = {},
): Promise<RoadGraph> {
  const { signal, onProgress } = options;

  if (isPartsManifestUrl(url)) {
    return parseRoadGraph(await fetchParts(url, { signal, onProgress }));
  }

  // This runs in the browser, and `url` is built by src/assetUrl.ts from a constant path
  // relative to the widget bundle — it is never user input, so there is no SSRF surface.
  // nosemgrep
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`Failed to load ${url}: ${res.status} ${res.statusText}`);
  if (!onProgress || !res.body) return parseRoadGraph(await res.arrayBuffer());

  const total = Number(res.headers.get("Content-Length")) || undefined;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.byteLength;
    onProgress(received, total);
  }
  const buf = new Uint8Array(received);
  let off = 0;
  for (const c of chunks) {
    buf.set(c, off);
    off += c.byteLength;
  }
  return parseRoadGraph(buf.buffer);
}

/**
 * Compressed-sparse-row adjacency, built in a couple of passes over the edge arrays.
 * Neighbours of node n: adjNode[adjStart[n] .. adjStart[n+1]), via edge adjEdge[...].
 */
export function buildAdjacency(g: RoadGraph) {
  const { nodeCount, edgeCount, edgeU, edgeV } = g;
  const adjStart = new Uint32Array(nodeCount + 1);
  for (let i = 0; i < edgeCount; i++) {
    adjStart[edgeU[i] + 1]++;
    adjStart[edgeV[i] + 1]++;
  }
  for (let n = 0; n < nodeCount; n++) adjStart[n + 1] += adjStart[n];

  const fill = adjStart.slice(0, nodeCount);
  const adjNode = new Uint32Array(edgeCount * 2);
  const adjEdge = new Uint32Array(edgeCount * 2);
  for (let i = 0; i < edgeCount; i++) {
    const u = edgeU[i], v = edgeV[i];
    adjNode[fill[u]] = v; adjEdge[fill[u]++] = i;
    adjNode[fill[v]] = u; adjEdge[fill[v]++] = i;
  }
  return { adjStart, adjNode, adjEdge };
}
