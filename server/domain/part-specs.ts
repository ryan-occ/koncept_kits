/**
 * Per-part production specs for the export package. One text-model call
 * (cheap compared to images) estimates dimensions for the included parts; if
 * it fails or returns junk, deterministic category estimates are used and the
 * package is clearly marked as estimated.
 */
import { z } from "zod";
import { AiError, type AiProvider } from "../ai";
import { CF_MATERIALS, type CfMaterial } from "../../shared/catalog";
import { PART_LABELS, type BuildConfig, type PartId } from "../../shared/types";
import type { VehicleDimensions } from "../../shared/vehicles";
import { includedParts, vehicleName } from "./prompts";
import { configSignature } from "./signature";

/** Verified facts about the selected car (from the vehicle library), used to size the parts. */
export interface VehicleFacts {
  generation: string | null;
  yearFrom: number;
  yearTo: number;
  dimensions: VehicleDimensions;
}

/** Specs depend on the config and on the car's verified size; either changing makes them stale. */
export function specsKey(config: BuildConfig, vehicle?: VehicleFacts | null): string {
  const d = vehicle?.dimensions;
  return d ? `${configSignature(config)}:${d.lengthMm ?? "-"}x${d.widthMm ?? "-"}x${d.heightMm ?? "-"}/${d.wheelbaseMm ?? "-"}` : configSignature(config);
}

/** How the laminate is made, so specs match the fabrication guide. */
export function resinSystemFor(cf: CfMaterial): string {
  if (cf.pattern === "random") return "Epoxy, compression moulded (forged)";
  if (cf.id === "dryCarbon") return "Epoxy pre-preg, autoclave cure";
  return "Epoxy, vacuum-bagged layup";
}

export interface PartSpec {
  partId: PartId;
  name: string;
  dimensions: { length: number; width: number; height: number };
  thickness: number;
  weight: number;
  mountingPoints: number;
  surfaceFinish: string;
  material: { grade: string; layerCount: number; resinSystem: string };
  notes: string;
}

const mm = z.number().finite().positive().max(6000);
const AiSpec = z.object({
  partId: z.string(),
  length: mm, width: mm, height: mm,
  thickness: z.number().finite().positive().max(50),
  weightKg: z.number().finite().positive().max(200),
  mountingPoints: z.number().int().min(0).max(80),
  notes: z.string().max(400).default(""),
});
const AiResponse = z.object({ parts: z.array(AiSpec).max(20) });

/** Typical envelope (mm) and mass (kg) by part for a mid-size car; scaled by category. */
const BASE: Record<PartId, { l: number; w: number; h: number; kg: number; pts: number }> = {
  front: { l: 1850, w: 420, h: 380, kg: 4.2, pts: 14 },
  sides: { l: 1900, w: 140, h: 220, kg: 2.6, pts: 10 },
  rear: { l: 1820, w: 380, h: 360, kg: 3.8, pts: 12 },
  wing: { l: 1500, w: 300, h: 260, kg: 2.4, pts: 6 },
  hood: { l: 1450, w: 1350, h: 120, kg: 7.5, pts: 8 },
  "front-fender": { l: 1050, w: 160, h: 620, kg: 2.1, pts: 9 },
  "rear-fender": { l: 1150, w: 180, h: 600, kg: 2.3, pts: 9 },
};

const CATEGORY_SCALE: Record<BuildConfig["category"], number> = {
  "sports-coupe": 1, hypercar: 1.02, suv: 1.12, muscle: 1.05, sedan: 1, "grand-tourer": 1.04,
  wagon: 1.02, classic: 0.95, pickup: 1.15, hatchback: 0.92, crossover: 1.06, minivan: 1.1,
};

function material(config: BuildConfig, partId: PartId) {
  const cf = CF_MATERIALS.find(m => m.id === config.carbonMaterialId) ?? CF_MATERIALS[0]!;
  const painted = config.parts[partId].finish === "body";
  return {
    surfaceFinish: painted ? `Painted body colour — ${config.paint.name}` : `Exposed ${cf.name}, clear gloss`,
    material: { grade: cf.name, layerCount: partId === "hood" ? 4 : 3, resinSystem: resinSystemFor(cf) },
  };
}

/** Extra width of bumpers on a wide-body car: the flares add roughly 60-80 mm per side. */
const WIDE_BODY_EXTRA_MM = 140;

/**
 * The length (as fitted) this car's own size implies for a part, or null when the
 * verified profile has no figure for it. Bumpers span the car's width, side skirts
 * the gap between the wheel arches, a rear wing stays inside the body width.
 */
export function fittedLength(partId: PartId, config: BuildConfig, vehicle?: VehicleFacts | null): number | null {
  const d = vehicle?.dimensions;
  if (!d) return null;
  if ((partId === "front" || partId === "rear") && d.widthMm) return d.widthMm - 30 + (config.wideBody ? WIDE_BODY_EXTRA_MM : 0);
  if (partId === "sides" && d.wheelbaseMm) return Math.max(1000, d.wheelbaseMm - 700);
  if (partId === "wing" && d.widthMm) return Math.round(d.widthMm * 0.8);
  return null;
}

export function estimatePartSpecs(config: BuildConfig, vehicle?: VehicleFacts | null): PartSpec[] {
  const scale = CATEGORY_SCALE[config.category] * (config.wideBody ? 1.04 : 1);
  return includedParts(config).map(partId => {
    const base = BASE[partId];
    const widen = config.wideBody && (partId === "front-fender" || partId === "rear-fender") ? 1.35 : 1;
    const generic = Math.round(base.l * scale);
    // With the car's verified size, the part is sized to this car; weight follows the length.
    const fitted = fittedLength(partId, config, vehicle);
    const length = fitted ?? generic;
    return {
      partId,
      name: PART_LABELS[partId],
      dimensions: {
        length,
        width: Math.round(base.w * scale * widen),
        height: Math.round(base.h * scale),
      },
      thickness: partId === "hood" ? 3 : 2.5,
      weight: Math.round(base.kg * scale * widen * (length / generic) * 10) / 10,
      mountingPoints: base.pts,
      ...material(config, partId),
      notes: fitted
        ? "Rule-based estimate sized to this car's verified factory dimensions — verify on the vehicle before fabrication."
        : "Rule-based estimate — verify against the vehicle before fabrication.",
    };
  });
}

export interface FitCheck { partId: PartId; ok: boolean; message: string }

/**
 * Compares each part's length with the size this car implies, so the guide can flag
 * a spec that would not fit (an AI estimate for the wrong car, or a generic size).
 */
export function fitChecks(config: BuildConfig, specs: PartSpec[], vehicle?: VehicleFacts | null): FitCheck[] {
  const d = vehicle?.dimensions;
  if (!d) return [];
  const out: FitCheck[] = [];
  for (const s of specs) {
    const expected = fittedLength(s.partId, config, vehicle);
    const length = s.dimensions.length;
    if (d.lengthMm && length > d.lengthMm) {
      out.push({ partId: s.partId, ok: false, message: `${length} mm is longer than the whole car (${d.lengthMm} mm).` });
    } else if (expected !== null) {
      const off = Math.abs(length - expected) / expected;
      out.push(length === expected
        ? { partId: s.partId, ok: true, message: `${length} mm, sized from this car's verified dimensions.` }
        : off <= 0.12
        ? { partId: s.partId, ok: true, message: `${length} mm fits this car (about ${expected} mm expected).` }
        : { partId: s.partId, ok: false, message: `${length} mm, but this car implies about ${expected} mm. Measure before making the plug.` });
    }
  }
  return out;
}

export function partSpecPrompt(config: BuildConfig, vehicle?: VehicleFacts | null): string {
  const parts = includedParts(config).map(id => `- ${id}: ${PART_LABELS[id]}`).join("\n");
  const d = vehicle?.dimensions;
  const size = d ? [
    d.lengthMm && `length ${d.lengthMm} mm`, d.widthMm && `width ${d.widthMm} mm`,
    d.heightMm && `height ${d.heightMm} mm`, d.wheelbaseMm && `wheelbase ${d.wheelbaseMm} mm`,
  ].filter(Boolean) : [];
  return [
    `You are an automotive composites engineer. Estimate production dimensions for aftermarket body-kit parts on a ${vehicleName(config)} (${config.bodyStyle}, ${config.category})${config.wideBody ? " with a wide-body conversion" : ""}, kit style "${config.kitStyleLabel}".`,
    ...(size.length ? [`VERIFIED FACTORY SIZE of this car (${vehicle!.generation ? `${vehicle!.generation} generation, ` : ""}model years ${vehicle!.yearFrom}-${vehicle!.yearTo}): ${size.join(", ")}. Every part must fit these dimensions.`] : []),
    `Parts:\n${parts}`,
    `Use the real vehicle's published dimensions where you know them (overall width, wheelbase, track). Give each part's bounding envelope in millimetres (length = across/along the car as fitted, width = depth, height), laminate thickness in mm, finished weight in kg, number of mounting points, and one short note.`,
    `Reply with JSON only: {"parts":[{"partId":"front","length":0,"width":0,"height":0,"thickness":0,"weightKg":0,"mountingPoints":0,"notes":""}]}`,
  ].join("\n\n");
}

export async function generatePartSpecs(
  ai: AiProvider,
  config: BuildConfig,
  vehicle?: VehicleFacts | null,
  signal?: AbortSignal,
): Promise<{ specs: PartSpec[]; source: "ai" | "estimate"; inputTokens: number; outputTokens: number }> {
  const estimates = estimatePartSpecs(config, vehicle);
  if (ai.mode === "mock" || estimates.length === 0) return { specs: estimates, source: "estimate", inputTokens: 0, outputTokens: 0 };
  try {
    const result = await ai.json(partSpecPrompt(config, vehicle), signal);
    const parsed = AiResponse.parse(result.value);
    const byId = new Map(parsed.parts.map(p => [p.partId, p]));
    // Every included part must come back; otherwise fall back wholesale so the package is consistent.
    if (!estimates.every(e => byId.has(e.partId))) throw new Error("incomplete part list");
    const specs = estimates.map(estimate => {
      const ai = byId.get(estimate.partId)!;
      return {
        ...estimate,
        dimensions: { length: Math.round(ai.length), width: Math.round(ai.width), height: Math.round(ai.height) },
        thickness: ai.thickness,
        weight: Math.round(ai.weightKg * 10) / 10,
        mountingPoints: ai.mountingPoints,
        notes: `AI estimate — verify before fabrication. ${ai.notes}`.trim(),
      };
    });
    return { specs, source: "ai", inputTokens: result.inputTokens, outputTokens: result.outputTokens };
  } catch (error) {
    if (signal?.aborted || (signal && error instanceof AiError && ["AI_QUOTA", "AI_RATE_LIMIT", "AI_NOT_CONFIGURED"].includes(error.code))) throw error;
    console.warn("[part-specs] falling back to rule-based estimates:", error instanceof Error ? error.message : error);
    return { specs: estimates, source: "estimate", inputTokens: 0, outputTokens: 0 };
  }
}
