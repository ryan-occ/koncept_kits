/**
 * Request validation (zod) for builds and vehicles. Server-side only: the browser imports
 * these files' types, never this module, so zod stays out of the client bundle.
 */
import { z } from "zod";
import { getHondaFactoryVariant } from "./catalog";
import { BODY_STYLES, PART_IDS, REAR_AERO, VEHICLE_CATEGORIES, WING_MOUNTINGS, type PartId } from "./types";

const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/);

export const PartConfigSchema = z.object({
  included: z.boolean(),
  finish: z.enum(["carbon", "body"]),
}).strict();

const BuildConfigBaseSchema = z.object({
  year: z.number().int().min(1900).max(2100),
  make: z.string().min(1).max(60),
  model: z.string().min(1).max(80),
  trim: z.string().min(1).max(40).optional(),
  category: z.enum(VEHICLE_CATEGORIES),
  bodyStyle: z.enum(BODY_STYLES),
  kitStyleId: z.string().min(1).max(60),
  kitStyleLabel: z.string().min(1).max(80),
  parts: z.object(Object.fromEntries(PART_IDS.map(id => [id, PartConfigSchema])) as Record<PartId, typeof PartConfigSchema>).strict(),
  carbonMaterialId: z.string().min(1).max(40),
  paint: z.object({
    name: z.string().min(1).max(80),
    hex,
    hex2: hex.optional(),
    shiftLabel: z.string().max(40).optional(),
    /** Finish from the Koncept Paint library, e.g. "gloss clear, fine metallic flake (85%)". */
    finish: z.string().trim().min(1).max(300).optional(),
  }).strict(),
  rim: z.object({
    styleId: z.string().min(1).max(40),
    styleName: z.string().min(1).max(60),
    size: z.string().min(1).max(10),
    colorName: z.string().min(1).max(40),
    colorHex: hex,
  }).strict(),
  wideBody: z.boolean(),
  rearAero: z.enum(REAR_AERO),
  wingMounting: z.enum(WING_MOUNTINGS).optional(),
}).strict();

export const BuildConfigSchema = BuildConfigBaseSchema.superRefine((config, ctx) => {
  if (config.trim && !getHondaFactoryVariant(config.make, config.model, config.year, config.trim)) {
    ctx.addIssue({
      code: "custom",
      path: ["trim"],
      message: "This factory variant is not available for the selected vehicle and year.",
    });
  }
});

const name = (max: number) => z.string().trim().min(1).max(max);
const year = z.number().int().min(1900).max(2100);
const mm = z.number().int().min(500).max(20_000).nullable();

export const VehicleRefSchema = z.object({ make: name(60), model: name(80), year }).strict();

export const VehicleProfileEditSchema = z.object({
  yearFrom: year,
  yearTo: year,
  generation: z.string().trim().max(80).nullable(),
  dimensions: z.object({ lengthMm: mm, widthMm: mm, heightMm: mm, wheelbaseMm: mm }).strict(),
  signatureCues: z.array(z.string().trim().min(1).max(200)).max(8),
  faceliftNotes: z.string().trim().max(1000).nullable(),
}).strict().refine(p => p.yearFrom <= p.yearTo, { message: "Year from must not be after year to.", path: ["yearTo"] });
