import { describe, expect, it } from "vitest";

import fixture from "@/lib/__fixtures__/openrouter-models.json";
import { buildCatalog, findModel, parseCatalogResponse } from "@/lib/model-catalog-config";
import { DIFFICULTY_TIER, builderModel, plannerModel, reviewerModel } from "@/lib/team-models";

const NOW = new Date("2026-11-21T00:00:00Z");
const live = buildCatalog(parseCatalogResponse(fixture, NOW), { now: NOW, fetchedAt: NOW.toISOString(), source: "stored" });
const tier = (model: string) => findModel(live, model)?.tier;

describe("plannerModel", () => {
  it("plans on the configured company's fast tier", () => {
    expect(plannerModel(live, "claude-sonnet-5-5")).toEqual({ model: "claude-haiku-5-5", tier: "fast" });
    expect(tier(plannerModel(live, "gpt-6.1-terra").model)).toBe("fast");
  });

  it("keeps a model no company takes", () => {
    expect(plannerModel(live, "retired-model").model).toBe("retired-model");
  });
});

describe("builderModel", () => {
  it("maps easy → fast, medium → the configured model, hard → flagship", () => {
    expect(DIFFICULTY_TIER).toEqual({ easy: "fast", medium: "balanced", hard: "flagship" });
    expect(builderModel(live, "claude-sonnet-5-5", "easy")).toEqual({ model: "claude-haiku-5-5", tier: "fast" });
    expect(builderModel(live, "claude-sonnet-5-5", "medium")).toEqual({ model: "claude-sonnet-5-5", tier: "balanced" });
    expect(builderModel(live, "claude-sonnet-5-5", "hard").tier).toBe("flagship");
  });

  it("treats the configured model as the model for medium, whatever its tier", () => {
    const flagship = builderModel(live, "claude-sonnet-5-5", "hard").model;
    expect(builderModel(live, flagship, "medium").model).toBe(flagship);
    expect(builderModel(live, "claude-haiku-5-5", "medium").model).toBe("claude-haiku-5-5");
  });

  it("builds a run without a rating on the configured model", () => {
    expect(builderModel(live, "gpt-6.1-terra", null).model).toBe("gpt-6.1-terra");
  });
});

describe("reviewerModel", () => {
  it("keeps the configured model when the Builder used another one", () => {
    expect(reviewerModel(live, "claude-sonnet-5-5", "claude-haiku-5-5").model).toBe("claude-sonnet-5-5");
    expect(reviewerModel(live, "claude-sonnet-5-5", null).model).toBe("claude-sonnet-5-5");
  });

  it("moves to another tier of the same company when the Builder used the same model", () => {
    const fromBalanced = reviewerModel(live, "claude-sonnet-5-5", "claude-sonnet-5-5");
    expect(fromBalanced.tier).toBe("flagship");
    expect(fromBalanced.model.startsWith("claude-")).toBe(true);
    const flagship = fromBalanced.model;
    expect(reviewerModel(live, flagship, flagship)).toEqual({ model: "claude-sonnet-5-5", tier: "balanced" });
    expect(reviewerModel(live, "claude-haiku-5-5", "claude-haiku-5-5")).toEqual({ model: "claude-sonnet-5-5", tier: "balanced" });
  });

  it("keeps a model no company takes", () => {
    expect(reviewerModel(live, "retired-model", "retired-model").model).toBe("retired-model");
  });
});
