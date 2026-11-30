import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import { buildAdjacency, parseRoadGraph } from "./loadRoadGraph";
import { buildNetworkData, edgeCategories } from "./networkData";
import { CATEGORY_ORDER } from "./roadStyle";

// Parses the real graph that ships in `public/data`, which is the cheapest way to catch a
// mismatch between the binary written by extract_road_graph.py and this decoder.
//
// The file ships split into parts (see src/data/parts.ts). It is reassembled here with
// node's own zlib rather than through `fetchParts`, so this stays a test of the decoder;
// the transfer format is covered by src/data/parts.test.ts.
const MANIFEST = new URL("../../public/data/roads.bin.parts.json", import.meta.url);

function loadFixture() {
  const manifest = JSON.parse(readFileSync(fileURLToPath(MANIFEST), "utf8"));
  const stored = Buffer.concat(
    manifest.parts.map((part: string) =>
      readFileSync(fileURLToPath(new URL(part, MANIFEST))),
    ),
  );
  const bytes = manifest.encoding === "gzip" ? gunzipSync(stored) : stored;
  return parseRoadGraph(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
  );
}

describe("parseRoadGraph", () => {
  const graph = loadFixture();

  it("reads the header", () => {
    expect(graph.nodeCount).toBeGreaterThan(0);
    expect(graph.edgeCount).toBeGreaterThan(0);
    expect(graph.nodeXY.length).toBe(graph.nodeCount * 2);
    expect(graph.edgeU.length).toBe(graph.edgeCount);
    expect(graph.edgeV.length).toBe(graph.edgeCount);
  });

  it("decodes coordinates into the extract's extent", () => {
    for (let i = 0; i < graph.nodeCount; i += 9973) {
      const lon = graph.nodeXY[2 * i];
      const lat = graph.nodeXY[2 * i + 1];
      expect(lon).toBeGreaterThanOrEqual(-30);
      expect(lon).toBeLessThanOrEqual(65);
      expect(lat).toBeGreaterThanOrEqual(30);
      expect(lat).toBeLessThanOrEqual(75);
    }
  });

  it("keeps edge endpoints inside the node array", () => {
    for (let i = 0; i < graph.edgeCount; i += 9973) {
      expect(graph.edgeU[i]).toBeLessThan(graph.nodeCount);
      expect(graph.edgeV[i]).toBeLessThan(graph.nodeCount);
      expect(graph.edgeLength[i]).toBeGreaterThanOrEqual(0);
    }
  });

  it("tells the road categories apart", () => {
    // v3 stores a category byte per edge; v2 derives it from kind / kind_detail.
    const cats = edgeCategories(graph);
    const seen = new Set(cats);
    expect(seen.has(CATEGORY_ORDER.indexOf("motorway"))).toBe(true);
    expect(seen.has(CATEGORY_ORDER.indexOf("ferry"))).toBe(true);
    for (let i = 0; i < graph.edgeCount; i += 9973) {
      expect(cats[i]).toBeLessThan(CATEGORY_ORDER.length);
    }
  });

  it("lists the timetabled ferries, on ferry edges", () => {
    const cats = edgeCategories(graph);
    const ferry = CATEGORY_ORDER.indexOf("ferry");
    const timed = graph.ferries.filter((f) => f.minutes !== undefined);
    expect(timed.length).toBeGreaterThan(0);
    for (const f of graph.ferries) {
      expect(f.edge).toBeLessThan(graph.edgeCount);
      expect(cats[f.edge]).toBe(ferry);
    }
    expect(graph.ferries.some((f) => f.name === "Dover-Calais" && f.minutes === 90)).toBe(true);
  });

  it("puts every edge in exactly one draw group", () => {
    const groups = buildNetworkData(graph);
    expect(groups.map((g) => g.category)).toEqual(CATEGORY_ORDER);
    const total = groups.reduce((sum, g) => sum + g.edgeIndex.length, 0);
    expect(total).toBe(graph.edgeCount);
    for (const g of groups) {
      expect(g.lines.length).toBe(g.edgeIndex.length);
      expect(g.lines.attributes.getSourcePosition.value.length).toBe(g.edgeIndex.length * 2);
    }
  });

  it("builds a symmetric adjacency index", () => {
    const { adjStart, adjNode } = buildAdjacency(graph);
    expect(adjStart[graph.nodeCount]).toBe(graph.edgeCount * 2);
    expect(adjNode.length).toBe(graph.edgeCount * 2);
  });
});
