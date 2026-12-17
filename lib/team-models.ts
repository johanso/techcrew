import type { Difficulty } from "@/lib/agent-run-config";
import { MODEL_TIERS, findModel, modelProvider, pickInTier, type ModelCatalog, type ModelTier } from "@/lib/model-catalog-config";

/**
 * Which model each stage of a run uses on the API route (docs/improvement-plan.md part 1.2), from the agent's configured
 * model: no new settings. Pure and client-safe; lib/agent-pipeline.ts applies it when a stage starts on an API key
 * (a stage on the owner's plan keeps the configured model). Every pick stays on the configured model's company.
 */

/** The Builder's tier per difficulty. Medium is the configured model itself, whatever its tier. */
export const DIFFICULTY_TIER: Record<Difficulty, ModelTier> = { easy: "fast", medium: "balanced", hard: "flagship" };

export type StageModel = { model: string; tier: ModelTier | null };

const tierOf = (catalog: ModelCatalog, model: string) => findModel(catalog, model)?.tier ?? null;

/** `tier`'s model on `configured`'s company, else the configured model (unknown company, or none in the catalog). */
function onTier(catalog: ModelCatalog, configured: string, tier: ModelTier): StageModel {
  const provider = modelProvider(configured);
  const picked = provider ? pickInTier(catalog, provider, tier) : null;
  return picked ? { model: picked, tier: tierOf(catalog, picked) ?? tier } : { model: configured, tier: tierOf(catalog, configured) };
}

/** The Planner always plans on its company's fast tier: planning reads and lists, it doesn't need the best model. */
export function plannerModel(catalog: ModelCatalog, configured: string): StageModel {
  return onTier(catalog, configured, "fast");
}

/**
 * The Builder's model for a card: easy → the fast tier, hard → the flagship, medium (or no rating, a run from before
 * the Planner) → the configured model.
 */
export function builderModel(catalog: ModelCatalog, configured: string, difficulty: Difficulty | null): StageModel {
  if (!difficulty || difficulty === "medium") return { model: configured, tier: tierOf(catalog, configured) };
  return onTier(catalog, configured, DIFFICULTY_TIER[difficulty]);
}

// Another tier to review on when the Reviewer would use the Builder's model: up from balanced, down from the
// flagship, up from fast; then the remaining one.
const OTHER_TIERS: Record<ModelTier, ModelTier[]> = {
  balanced: ["flagship", "fast"],
  flagship: ["balanced", "fast"],
  fast: ["balanced", "flagship"],
};

/**
 * The Reviewer's model: its configured one, unless that's the model the Builder used in this run, so the review
 * doesn't share the Builder's blind spots. Then another tier of the same company (OTHER_TIERS); the configured model
 * when the company has no other.
 */
export function reviewerModel(catalog: ModelCatalog, configured: string, builder: string | null): StageModel {
  if (!builder || builder !== configured) return { model: configured, tier: tierOf(catalog, configured) };
  const provider = modelProvider(configured);
  if (!provider) return { model: configured, tier: null };
  for (const tier of OTHER_TIERS[tierOf(catalog, configured) ?? "balanced"]) {
    const picked = pickInTier(catalog, provider, tier);
    if (picked && picked !== configured) return { model: picked, tier: tierOf(catalog, picked) ?? tier };
  }
  return { model: configured, tier: tierOf(catalog, configured) };
}

/** Whether a value is a model tier (a stored `agent_runs.builder_tier`). */
export function isModelTier(value: unknown): value is ModelTier {
  return typeof value === "string" && (MODEL_TIERS as readonly string[]).includes(value);
}
