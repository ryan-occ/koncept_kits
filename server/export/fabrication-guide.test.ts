import { describe, expect, it } from "vitest";
import { defaultConfig, withVehicle } from "../../shared/defaults";
import { PART_IDS, type BuildConfig, type PartId } from "../../shared/types";
import { estimatePartSpecs, fitChecks, partSpecPrompt, specsKey, type VehicleFacts } from "../domain/part-specs";
import { fabricationGuide, fabricationGuidePdf, fabricationGuideText } from "./fabrication-guide";

/** A verified Golf GTI Mk7-sized car (figures for the test only). */
const GOLF: VehicleFacts = {
  generation: "Mk7", yearFrom: 2013, yearTo: 2021,
  dimensions: { lengthMm: 4268, widthMm: 1799, heightMm: 1442, wheelbaseMm: 2631 },
};

function config(carbonMaterialId: string, finishes: Partial<Record<PartId, "carbon" | "body">> = {}): BuildConfig {
  const base = withVehicle(defaultConfig(), "Volkswagen", "Golf GTI (Mk7)", 2013);
  const parts = Object.fromEntries(PART_IDS.map(id => [id, { included: true, finish: finishes[id] ?? "carbon" }])) as BuildConfig["parts"];
  return { ...base, carbonMaterialId, parts };
}
const guideFor = (c: BuildConfig, vehicle: VehicleFacts | null = GOLF) =>
  fabricationGuide({ name: "Test", buildId: 7, config: c, specs: estimatePartSpecs(c, vehicle), specSource: "estimate", vehicle });
const guideText = (c: BuildConfig, vehicle: VehicleFacts | null = GOLF) => fabricationGuideText(guideFor(c, vehicle));

describe("fabrication guide", () => {
  it("tells forged carbon builds to compression mould in a matched mould, without plies", () => {
    const text = guideText(config("forged"));
    expect(text).toContain("compression moulded");
    expect(text).toContain("MATCHED two-part mould");
    expect(text).toContain("Forged charge: about");
    expect(text).toContain("compression moulded (forged)");
    expect(text).not.toContain("plies");
    expect(text).not.toContain("vacuum bag so the cloth");
  });

  it("uses woven layup for woven cloth and pre-preg for dry carbon", () => {
    expect(guideText(config("3kPlain"))).toContain("woven carbon cloth");
    expect(guideText(config("3kPlain"))).toContain("about 3 plies");
    expect(guideText(config("dryCarbon"))).toContain("autoclave");
    expect(guideText(config("dryCarbon"))).toContain("Pre-preg: about");
    expect(guideText(config("kevlarHybrid"))).toContain("aramid shears");
  });

  it("separates painted from carbon parts and gives every included part its own page", () => {
    const c = config("2x2Twill", { hood: "body" });
    const guide = guideFor(c);
    const text = fabricationGuideText(guide);
    expect(text).toMatch(/Painted body colour, .*: Vented hood\./);
    expect(text).toMatch(/Exposed carbon \(2×2 Twill Weave\): Front bumper & splitter/);
    expect(guide.parts.map(p => p.partId)).toEqual([...PART_IDS]);
    const hood = guide.parts.find(p => p.partId === "hood")!;
    expect(hood.drawingNumber).toBe("VD-0007-HOOD");
    expect(hood.notes[0]).toContain("Keep the factory latch");
    expect(hood.materials.join(" ")).toContain("fibreglass or plain carbon (painted part)");
    expect(hood.checklist).toContain("Primed, painted and clear coated");
    expect(text).toContain("[ ] 9 mounting points drilled and inserts fitted".replace("9", String(c.parts.hood ? estimatePartSpecs(c, GOLF).find(s => s.partId === "hood")!.mountingPoints : 0)));
  });

  it("names the exact car on every part page and in the checklist", () => {
    const guide = guideFor(config("3kPlain"));
    for (const page of guide.parts) {
      expect(page.vehicle).toBe("2013 Volkswagen Golf GTI (Mk7)");
      expect(page.specRows[0]![1]).toContain("2013 Volkswagen Golf GTI (Mk7) (Mk7 generation, model years 2013-2021)");
      expect(page.checklist[0]).toBe("Measured on the 2013 Volkswagen Golf GTI (Mk7) and envelope confirmed");
    }
  });

  it("stays short when the build has no kit parts", () => {
    const c = defaultConfig();
    const none = { ...c, parts: Object.fromEntries(PART_IDS.map(id => [id, { ...c.parts[id], included: false }])) } as BuildConfig;
    const guide = fabricationGuide({ name: "Test", config: none, specs: [], specSource: "estimate" });
    expect(guide.sections.map(s => s.heading)).toEqual(["Read first", "The car", "The kit"]);
    expect(guide.parts).toEqual([]);
  });

  it("renders a PDF with a page per part", async () => {
    const pdf = await fabricationGuidePdf(guideFor(config("forged")));
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    // Cover pages plus one page for each of the seven parts.
    expect((pdf.toString("latin1").match(/\/Type \/Page\b/g) ?? []).length).toBeGreaterThanOrEqual(PART_IDS.length + 1);
  });
});

describe("consistency with the selected car", () => {
  it("sizes bumpers, skirts and wing to the car's verified dimensions", () => {
    const c = config("3kPlain");
    const specs = estimatePartSpecs(c, GOLF);
    const len = (id: PartId) => specs.find(s => s.partId === id)!.dimensions.length;
    expect(len("front")).toBe(1799 - 30);
    expect(len("rear")).toBe(1799 - 30);
    expect(len("sides")).toBe(2631 - 700);
    expect(len("wing")).toBe(Math.round(1799 * 0.8));
    expect(fitChecks(c, specs, GOLF).every(k => k.ok)).toBe(true);
    // Wide-body bumpers grow with the flares.
    expect(estimatePartSpecs({ ...c, wideBody: true }, GOLF).find(s => s.partId === "front")!.dimensions.length).toBe(1799 - 30 + 140);
  });

  it("flags a part that does not fit this car", () => {
    const c = config("3kPlain");
    const specs = estimatePartSpecs(c, GOLF).map(s => s.partId === "front" ? { ...s, dimensions: { ...s.dimensions, length: 2400 } } : s);
    const guide = guideFor(c);
    const text = fabricationGuideText({ ...guide, ...fabricationGuide({ name: "Test", buildId: 7, config: c, specs, specSource: "ai", vehicle: GOLF }) });
    expect(text).toContain("CHECK - Front bumper & splitter: 2400 mm, but this car implies about 1769 mm");
    expect(text).toContain("Fit check: CHECK");
  });

  it("says so when the car has no verified profile, and keeps generic sizes", () => {
    const c = config("3kPlain");
    expect(guideText(c, null)).toContain("No verified vehicle profile for the 2013 Volkswagen Golf GTI (Mk7)");
    expect(estimatePartSpecs(c, null)).toEqual(estimatePartSpecs(c));
    expect(fitChecks(c, estimatePartSpecs(c), null)).toEqual([]);
  });

  it("refreshes specs when the car's verified size changes and tells the AI the size", () => {
    const c = config("3kPlain");
    expect(specsKey(c, GOLF)).not.toBe(specsKey(c, null));
    expect(specsKey(c, GOLF)).not.toBe(specsKey(c, { ...GOLF, dimensions: { ...GOLF.dimensions, widthMm: 1800 } }));
    expect(partSpecPrompt(c, GOLF)).toContain("VERIFIED FACTORY SIZE of this car (Mk7 generation, model years 2013-2021): length 4268 mm, width 1799 mm");
  });
});
