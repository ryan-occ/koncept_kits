// Rear-aero rules the browser needs (which spoilers fit a body style, which kits force a GT wing).
// Kept apart from car-rules.ts, whose prompt text is server-only, so the client bundle stays small.
// ─── Body-fit rear aero policy ───────────────────────────────────────────────

export type RearAeroType = "gt-wing" | "duck-tail" | "boot-lip" | "roofline-lip" | "deck-lid-lip" | "bed-rail-spoiler" | "none";

export type RearWingMounting = "swan-neck" | "pedestal" | "trunk-mount";

export interface SpoilerOption {
  type: RearAeroType;
  label: string;
  description: string;
}

const SPOILER_LABELS: Record<RearAeroType, string> = {
  "gt-wing": "GT Wing",
  "duck-tail": "Duck-Tail",
  "boot-lip": "Boot Lip",
  "roofline-lip": "Roofline Lip",
  "deck-lid-lip": "Deck Lid Lip",
  "bed-rail-spoiler": "Bed-Rail Spoiler",
  "none": "None",
};

const SPOILER_DESCRIPTIONS: Record<RearAeroType, string> = {
  "gt-wing": "Elevated race-grade wing with swan-neck stanchions for maximum downforce",
  "duck-tail": "Classic integrated duck-tail moulded into the deck lid for subtle rear downforce",
  "boot-lip": "Flush surface-bonded lip spoiler on the boot lid trailing edge, minimal profile",
  "roofline-lip": "Slim roofline lip bonded along the top rear edge of the roof or hatch",
  "deck-lid-lip": "Low-profile deck lid lip preserving the convertible roofline silhouette",
  "bed-rail-spoiler": "Bed-rail or tailgate lip reducing bed-turbulence drag on the truck body",
  "none": "Clean tail — no spoiler or wing",
};

/** Compatible spoiler types per body style. First entry is the body-type default. */
const BODY_STYLE_COMPATIBLE_SPOILERS: Record<string, ReadonlyArray<RearAeroType>> = {
  sedan:       ["boot-lip", "duck-tail", "gt-wing"],
  coupe:       ["duck-tail", "boot-lip", "gt-wing"],
  hatchback:   ["roofline-lip", "duck-tail", "gt-wing"],
  wagon:       ["roofline-lip", "boot-lip"],
  suv:         ["roofline-lip", "gt-wing"],
  convertible: ["deck-lid-lip", "boot-lip"],
  truck:       ["bed-rail-spoiler"],
};

/** Compatible spoiler types per vehicle category. First entry is the default. */
const CATEGORY_COMPATIBLE_SPOILERS: Record<string, ReadonlyArray<RearAeroType>> = {
  "sports-coupe": ["duck-tail", "boot-lip", "gt-wing"],
  "hypercar":     ["gt-wing"],
  "suv":          ["roofline-lip", "gt-wing"],
  "muscle":       ["duck-tail", "boot-lip", "gt-wing"],
  "sedan":        ["boot-lip", "duck-tail", "gt-wing"],
  "grand-tourer": ["boot-lip", "duck-tail"],
  "wagon":        ["roofline-lip", "boot-lip"],
  "classic":      ["duck-tail", "boot-lip", "gt-wing"],
  "pickup":       ["bed-rail-spoiler"],
  "hatchback":    ["roofline-lip", "duck-tail", "gt-wing"],
  "crossover":    ["roofline-lip", "gt-wing"],
  "minivan":      ["roofline-lip"],
};

/** Returns the list of RearAeroType values compatible with the given body style / category. */
export function getCompatibleSpoilerTypes(bodyStyle: string, vehicleCategory: string): ReadonlyArray<RearAeroType> {
  return BODY_STYLE_COMPATIBLE_SPOILERS[bodyStyle] ?? CATEGORY_COMPATIBLE_SPOILERS[vehicleCategory] ?? ["boot-lip", "duck-tail", "gt-wing"];
}

/** Returns the default (first) spoiler type for a body style / category without kit overrides. */
export function getDefaultSpoilerType(bodyStyle: string, vehicleCategory: string): RearAeroType {
  return getCompatibleSpoilerTypes(bodyStyle, vehicleCategory)[0] ?? "boot-lip";
}

/** Builds full SpoilerOption metadata for an array of types. */
export function buildSpoilerOptions(types: ReadonlyArray<RearAeroType>): SpoilerOption[] {
  return types.map(t => ({ type: t, label: SPOILER_LABELS[t], description: SPOILER_DESCRIPTIONS[t] }));
}

/** Returns true if the kit style ID forces a GT wing (track/race/drag kits). */
export function isTrackWingKitId(kitStyleId: string): boolean {
  return TRACK_WING_KIT_IDS.has(kitStyleId);
}

/**
 * Kit IDs whose theme clearly calls for a tall GT/race wing.
 * Used when the specific kit ID is known (render pipeline).
 */
const TRACK_WING_KIT_IDS = new Set([
  "gt3-track",
  "gt4-street",
  "time-attack",
  "lemans-proto",
  "trofeo-comp",
  "circuit-king",
  "drag-racer",
  "rs-avant-race",
  "squadra-corse",
  "aero-pure",
  "endurance-gt",
  "shooting-brake-gt",
]);

/**
 * Kit name patterns whose theme clearly calls for a tall GT/race wing.
 * Used when only the human-readable kit name is available (spec pipeline).
 */
const TRACK_WING_KIT_NAME_PATTERNS = [
  /gt3\s*track/i,
  /gt4\s*street/i,
  /time\s*attack/i,
  /le\s*mans\s*proto/i,
  /trofeo\s*comp/i,
  /circuit\s*king/i,
  /drag\s*racer/i,
  /rs\s*avant\s*race/i,
  /squadra\s*corse/i,
  /aerodynamica\s*pure/i,
  /endurance\s*gt/i,
  /shooting\s*brake\s*gt/i,
];

/** Returns true if the kit name matches a track/race/drag wing kit. */
export function isTrackWingKitName(kitName: string): boolean {
  return TRACK_WING_KIT_NAME_PATTERNS.some(p => p.test(kitName));
}
