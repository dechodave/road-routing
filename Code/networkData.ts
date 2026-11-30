// Turn a RoadGraph into GPU-ready binary buffers, one group per road category.
// deck.gl draws these directly; nothing is converted to GeoJSON or JS objects.

import type { RoadGraph } from "./loadRoadGraph";
import { categorize, CATEGORY_ORDER, type RoadCategory } from "./roadStyle";

export interface CategoryData {
  category: RoadCategory;
  /** graph edge id for each drawn item (used to look up details when hovering) */
  edgeIndex: Uint32Array;
  /** straight segments between junctions (always present) */
  lines: {
    length: number;
    attributes: {
      getSourcePosition: { value: Float32Array; size: 2 };
      getTargetPosition: { value: Float32Array; size: 2 };
    };
  };
  /** real road shapes, only when the graph was built with geometry */
  paths?: {
    length: number;
    startIndices: Uint32Array;
    attributes: { getPath: { value: Float32Array; size: 2 } };
  };
}

/** Each edge's category as an index into CATEGORY_ORDER (the draw order). */
export function edgeCategories(g: RoadGraph): Uint8Array {
  if (g.edgeCategory) {
    // Version 3: the writer already decided; only its numbering has to be translated.
    // A name the app does not know is drawn and routed as a minor road.
    const minor = CATEGORY_ORDER.indexOf("minor");
    const names = g.categoryNames ?? [];
    const lookup = new Uint8Array(256).fill(minor);
    names.forEach((name, i) => {
      const c = CATEGORY_ORDER.indexOf(name as RoadCategory);
      if (c >= 0) lookup[i] = c;
    });
    const src = g.edgeCategory;
    const out = new Uint8Array(g.edgeCount);
    for (let i = 0; i < g.edgeCount; i++) out[i] = lookup[src[i]];
    return out;
  }

  // Version 2: derive it from the dictionary-encoded kind / kind_detail columns.
  const kindCodes = g.propCodes.kind;
  const detailCodes = g.propCodes.kind_detail;
  const kinds = g.propValues.kind ?? [];
  const details = g.propValues.kind_detail ?? [];
  const cache = new Map<number, number>();
  const out = new Uint8Array(g.edgeCount);
  for (let i = 0; i < g.edgeCount; i++) {
    const kc = kindCodes ? kindCodes[i] : 0;
    const dc = detailCodes ? detailCodes[i] : 0;
    const key = kc * 65536 + dc;
    let cat = cache.get(key);
    if (cat === undefined) {
      cat = CATEGORY_ORDER.indexOf(
        categorize(kc ? kinds[kc - 1] : undefined, dc ? details[dc - 1] : undefined),
      );
      cache.set(key, cat);
    }
    out[i] = cat;
  }
  return out;
}

export function buildNetworkData(g: RoadGraph): CategoryData[] {
  const cats = edgeCategories(g);
  const counts = new Uint32Array(CATEGORY_ORDER.length);
  for (let i = 0; i < g.edgeCount; i++) counts[cats[i]]++;

  const groups: CategoryData[] = CATEGORY_ORDER.map((category, c) => {
    const n = counts[c];
    return {
      category,
      edgeIndex: new Uint32Array(n),
      lines: {
        length: n,
        attributes: {
          getSourcePosition: { value: new Float32Array(n * 2), size: 2 },
          getTargetPosition: { value: new Float32Array(n * 2), size: 2 },
        },
      },
    };
  });

  const fill = new Uint32Array(CATEGORY_ORDER.length);
  const { nodeXY, edgeU, edgeV } = g;
  for (let i = 0; i < g.edgeCount; i++) {
    const c = cats[i];
    const k = fill[c]++;
    const grp = groups[c];
    grp.edgeIndex[k] = i;
    const src = grp.lines.attributes.getSourcePosition.value;
    const dst = grp.lines.attributes.getTargetPosition.value;
    const u = edgeU[i], v = edgeV[i];
    src[2 * k] = nodeXY[2 * u];
    src[2 * k + 1] = nodeXY[2 * u + 1];
    dst[2 * k] = nodeXY[2 * v];
    dst[2 * k + 1] = nodeXY[2 * v + 1];
  }

  if (g.geomStart && g.geomXY) {
    const gs = g.geomStart, gxy = g.geomXY;
    for (const grp of groups) {
      const n = grp.edgeIndex.length;
      let total = 0;
      for (let k = 0; k < n; k++) {
        const e = grp.edgeIndex[k];
        total += gs[e + 1] - gs[e];
      }
      const positions = new Float32Array(total * 2);
      const startIndices = new Uint32Array(n);
      let p = 0;
      for (let k = 0; k < n; k++) {
        const e = grp.edgeIndex[k];
        startIndices[k] = p;
        positions.set(gxy.subarray(2 * gs[e], 2 * gs[e + 1]), 2 * p);
        p += gs[e + 1] - gs[e];
      }
      grp.paths = { length: n, startIndices, attributes: { getPath: { value: positions, size: 2 } } };
    }
  }
  return groups;
}
