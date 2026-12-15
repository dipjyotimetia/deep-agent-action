import { setupDeepAgentsEngine } from "./deepagents.js";
import type { AgentEngine, EngineFactory, EngineId, EngineSetup } from "./types.js";

/**
 * Every engine the action can run. Adding one means adding its id to
 * `ENGINE_IDS` and a factory here; the type below makes a missing entry a
 * compile error. Factories are static imports, like provider models.
 */
const ENGINES: Record<EngineId, EngineFactory> = {
  deepagents: setupDeepAgentsEngine,
};

/** Prepare the workflow's configured engine for this run. */
export function createEngine(setup: EngineSetup): Promise<AgentEngine> {
  return ENGINES[setup.config.engine](setup);
}
