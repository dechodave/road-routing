// How each road category is drawn, and from which map zoom it appears.
// Categories are derived from the graph's `kind` / `kind_detail` properties.

export type RoadCategory =
  | "motorway"
  | "trunk"
  | "primary"
  | "secondary"
  | "tertiary"
  | "minor"
  | "link"
  | "ferry";

export interface CategoryStyle {
  label: string;
  color: [number, number, number, number];
  /** line width in screen pixels */
  width: number;
  /** drawn only when the map zoom is at least this */
  minZoom: number;
}

export const CATEGORY_STYLES: Record<RoadCategory, CategoryStyle> = {
  motorway:  { label: "Motorway",        color: [214, 40, 57, 255],   width: 2.2, minZoom: 0 },
  trunk:     { label: "Trunk road",      color: [240, 124, 32, 255],  width: 1.8, minZoom: 0 },
  ferry:     { label: "Ferry / shuttle", color: [37, 99, 235, 255],   width: 1.8, minZoom: 0 },
  primary:   { label: "Primary road",    color: [212, 160, 23, 255],  width: 1.4, minZoom: 5 },
  secondary: { label: "Secondary road",  color: [77, 145, 60, 255],   width: 1.1, minZoom: 6 },
  link:      { label: "Slip road",       color: [168, 85, 247, 255],  width: 1.0, minZoom: 8 },
  tertiary:  { label: "Tertiary road",   color: [56, 120, 180, 255],  width: 0.9, minZoom: 7 },
  minor:     { label: "Minor road",      color: [120, 120, 130, 255], width: 0.7, minZoom: 8 },
};

/** Draw order: first is drawn underneath. */
export const CATEGORY_ORDER: RoadCategory[] = [
  "minor", "tertiary", "link", "secondary", "primary", "trunk", "motorway", "ferry",
];

/**
 * Assumed travel speed per category, in km/h. Routing turns these into a travel time for
 * every edge (`length / speed`), so they are the only thing that decides what "fastest"
 * means. Overridable per deployment — see `roadSpeedsKph` in src/main.config.ts.
 *
 * `ferry` only prices crossings without a timetabled time in the graph's ferry table;
 * those with one use it (see Router.setSpeeds). 0 still switches every ferry off.
 */
export const DEFAULT_SPEEDS_KPH: Record<RoadCategory, number> = {
  motorway: 110,
  trunk: 90,
  primary: 75,
  secondary: 60,
  tertiary: 50,
  link: 45,
  minor: 35,
  ferry: 25,
};

/**
 * The order a *positional* speed array is read in — fastest road class first, matching how
 * the legend is listed, because somebody typing `[120, 100, 80, ...]` into a Workshop
 * variable should not have to know this file's draw order.
 */
export const SPEED_ORDER: RoadCategory[] = [
  "motorway", "trunk", "primary", "secondary", "tertiary", "minor", "link", "ferry",
];

export function categorize(kind: unknown, kindDetail: unknown): RoadCategory {
  if (kind === "ferry") return "ferry";
  const d = typeof kindDetail === "string" ? kindDetail : "";
  if (d.endsWith("_link")) return "link";
  switch (d) {
    case "motorway": return "motorway";
    case "trunk": return "trunk";
    case "primary": return "primary";
    case "secondary": return "secondary";
    case "tertiary": return "tertiary";
    default: return "minor";
  }
}
