# Offline Road Routing Map: How It Works

This app shows a map of Europe and calculates road routes and travel times. It works entirely offline: all the data ships with the app in `public/data` and is loaded in the browser.

There are two separate datasets:

| Dataset | File | Purpose |
|---|---|---|
| Road network | `roads.bin` | The graph that routes are calculated on |
| Basemap | `europe_z7.pmtiles` | The background map that everything is drawn over |

---

## 1. How the road network is stored

The road network is a custom binary file called **RGR1 (format version 2)**. It was produced from OpenStreetMap-derived PMTiles road data (zoom 9) by a Python extraction script.

### Contents

| | |
|---|---|
| Junctions (nodes) | 1,516,406 |
| Road segments (edges) | 2,254,943 |
| Total road length | ~3.6 million km |
| Extent | lon −10.4° to 60.5°, lat 33.7° to 71.0° |
| Road geometry | Not included (`hasGeometry: false`): each edge is a straight line between two junctions |
| Connectivity | One connected network; every junction can reach every other |

### File layout

```
[ "RGR1" ][ header length (uint32) ][ JSON header ][ binary buffers ... ]
```

The **JSON header** describes the file: the counts, the coordinate scale, the length unit, the property lookup lists, and a table giving the type, offset and length of every buffer. The **binary buffers** follow it:

| Buffer | Type | What it holds |
|---|---|---|
| `node_xy` | uint8 | Junction coordinates (compressed, see below) |
| `edge_u`, `edge_v` | uint32 | The two junctions at each end of a segment |
| `edge_len` | uint16 | Segment length in 10 m units (±5 m accuracy) |
| `edge_len_overflow_*` | uint32 / float32 | Exact lengths for any segment over 655 km (currently none) |
| `edge_category` | uint8 | Road category per edge: motorway, trunk, primary, secondary, tertiary, minor, link or ferry (names listed in the header's `categories`) |

Ferry names and crossing times are not stored per edge. They are in a small `ferries` table in the JSON header, one entry per crossing: `{ "edge": 123456, "name": "Dover-Calais", "minutes": 90 }`.

### Compression tricks

- **Coordinates:** degrees are scaled by 100,000 into integers. Each value is stored as the difference from the previous point, zigzag-encoded so small negative and positive differences both become small numbers, and then split into *byte planes* (all the first bytes together, then all the second bytes, and so on). Because most differences are small, the higher planes are mostly zeros and gzip compresses them very well.
- **Properties use lookup codes:** each edge stores a small code. 0 means missing, and any other code `n` means the `n`-th value in the header's list.
- **Zero-copy loading:** the index and property arrays are used directly as views onto the downloaded bytes. Only the coordinates and lengths are decoded, in one quick pass.

## 2. How the road network is chunked

The file is gzipped and described by a **parts manifest** (`roads.bin.parts.json`):

| | |
|---|---|
| Encoding | gzip |
| Uncompressed size | ~43.7 MB |
| Stored size | ~13.5 MB |
| Parts | 1 (`roads.bin.part000.bin`) |

At load time, `loadRoadGraph()` sees a `.parts.json` URL and calls `fetchParts()`. That downloads each part, joins them, un-gzips the result and passes the bytes to `parseRoadGraph()`. The progress bar counts the *stored* bytes, so it finishes at ~13.5 MB.

## 3. How the basemap is stored and chunked

The basemap is a **PMTiles** archive: a single file containing a whole pyramid of map tiles, from zoom 0 down to zoom 7. An internal directory says where each tile sits inside the file, so the viewer can find any tile without a tile server.

It uses the same parts-manifest system (`europe_z7.pmtiles.parts.json`):

| | |
|---|---|
| Encoding | none (the tiles inside a PMTiles file are already compressed) |
| Total size | 62,012,459 bytes (~62 MB) |
| Chunk size | 15,728,640 bytes (15 MiB) |
| Parts | 4 (`part000` … `part003`) |

The file is split into fixed-size 15 MiB pieces so that each one stays under hosting and upload size limits. The original file is rebuilt by joining the parts back together in order.

## 4. How the road network is used

### Drawing the roads

- **`roadStyle.ts`** sorts every edge into one of 8 categories using `kind` and `kind_detail`: motorway, trunk, primary, secondary, tertiary, minor, link (slip road) and ferry. Each category has a colour, a line width and a minimum zoom level.
- **`networkData.ts`** builds one group of buffers per category, holding the start and end positions of every edge. deck.gl draws these straight from typed arrays, with no conversion to GeoJSON.
- **Draw order:** minor first, ferry last, so the major roads are drawn on top.

### Building the router (`Router` in `routing.ts`)

1. **Adjacency list:** a compact list of each junction's neighbours, built in two passes over the edges, so all of a junction's connections can be found instantly.
2. **Edge costs:** each segment's travel time in seconds is worked out once, up front (see below).
3. **Junction costs:** a penalty in seconds for every node where **3 or more** segments meet.
4. All search arrays are allocated once and reused for every route, to avoid pauses for memory clean-up.

### Calculations

**Speeds (km/h, default):**

| Motorway | Trunk | Primary | Secondary | Tertiary | Link | Minor | Ferry |
|---|---|---|---|---|---|---|---|
| 110 | 90 | 75 | 60 | 50 | 45 | 35 | 25 |

These can be overridden with a list of numbers read in the order motorway → ferry (`resolveSpeeds`). A speed of **0 makes that category impassable**, for example to switch ferries off.

**Edge travel time:**

```
seconds = length_m / (speed_m_per_s × urbanFactor)
```

**Urban slowdown:** short segments are treated as a stand-in for built-up areas. This applies only to primary, secondary, tertiary and minor roads, not motorways, slip roads or ferries.

```
length ≤ 300 m          → factor 0.7
300 m < length < 600 m  → linear ramp from 0.7 to 1.0
length ≥ 600 m          → factor 1.0
```

The ramp avoids a sudden jump where a 299 m segment would be much slower than a 301 m one.

**Junction penalty:** 5 seconds, charged on arrival at each node with 3 or more connections. It stands in for traffic lights, roundabouts and turning. The start and end points of a route are not charged.

**Route total:**

```
route seconds = Σ edge seconds + Σ junction penalties (junctions passed through)
```

This is summed again in double precision after the search, to avoid rounding drift from the float32 search scores.

### Searches

- **Snapping a click to the road** (`nearestNode`): checks every routable junction and picks the nearest, scaling longitude by cos(latitude). It takes a few milliseconds.
- **Snapping many points** (`nearestNodeWithin`): uses a spatial grid of 0.05° cells, built when first needed, for snapping thousands of units within a set radius such as 25 km. It returns `null` if no road is that close (for example, at sea).
- **Point-to-point route** (`route`): **A\*** search using a binary min-heap. The heuristic is:

  ```
  h(n) = straight_line_metres(n → target) × 0.97 / fastest_speed_m_per_s
  ```

  Because no road is faster than the fastest speed and no road is shorter than the straight line, the heuristic never overestimates the remaining time. That guarantees A\* returns the truly fastest route. The 0.97 factor covers the error in the flat-earth distance calculation. Setting `useHeuristic: false` turns the search into plain Dijkstra, which the tests use to check the result.
- **One-to-many travel times** (`travelTimesFrom`): a single **Dijkstra** search outward from a destination gives the road time from *every* junction to it. Because roads are two-way, this equals the time from each junction to the destination. It can stop at a `maxSeconds` limit. This is what makes arrival estimates for ~14,000 units fast, and it mirrors the server-side `RoadNetwork.travelTimesFrom` so both sides give the same answers.

### Outputs of a route

`nodes`, `edges`, `path` (lon/lat points for drawing), `seconds`, `junctionSeconds`, `junctions`, `metres`, plus `expanded` and `millis` for diagnostics.


---

## Other possible sources of data

- **Geofabrik:** `europe-latest.osm.pbf` (OpenStreetMap)
- **Overture Maps:** Transportation theme (segments + connectors, GeoParquet)
- **OSRM / Valhalla / GraphHopper:** routing engines whose preprocessed OSM graph you can export
- **EuroGeographics:** EuroGlobalMap (1:1M) and EuroRegionalMap (1:250k)
- **GRIP:** Global Roads Inventory Project (CC0, 2018)
- **National datasets:** OS Open Roads (UK), NWB (Netherlands), IGN ROUTE 500 (France)
- **Commercial:** HERE, TomTom
