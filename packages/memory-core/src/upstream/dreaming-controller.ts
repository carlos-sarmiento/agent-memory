import { normalizeMemoryCoreWorkspaceKey } from "../dreaming/state.js";
import { includesSystemEventToken, formatErrorMessage } from "./dreaming-shared.js";
import { appendFailedDreamingEvent } from "./dreaming-events.js";
import { MEMORY_DREAMING_SYSTEM_EVENT_TEXT as DREAMING_SYSTEM_EVENT_TEXT, resolveMemoryDeepDreamingConfig, type DreamingHostConfig as OpenClawConfig } from "./host/dreaming-config.js";
import type { DreamingCompletion } from "./host/dreaming-completion.js";
import type { NarrativePhaseData } from "./dreaming-narrative.js";
type ShortTermPromotionDreamingConfig = ReturnType<typeof resolveMemoryDeepDreamingConfig>;
type Logger = { info(message: string): void; warn(message: string): void; error(message: string): void };
function formatRepairSummary(repair: {
  rewroteStore: boolean;
  removedInvalidEntries: number;
  removedDanglingEntries?: number;
  removedOverflowEntries?: number;
  removedStaleLock: boolean;
}): string {
  const actions: string[] = [];
  if (repair.rewroteStore) {
    const removedOverflowEntries = repair.removedOverflowEntries ?? 0;
    const details = [
      repair.removedInvalidEntries > 0 ? `-${repair.removedInvalidEntries} invalid` : null,
      (repair.removedDanglingEntries ?? 0) > 0
        ? `-${repair.removedDanglingEntries} dangling`
        : null,
      removedOverflowEntries > 0 ? `-${removedOverflowEntries} overflow` : null,
    ]
      .filter(Boolean)
      .join(", ");
    actions.push(`rewrote recall store${details ? ` (${details})` : ""}`);
  }
  if (repair.removedStaleLock) {
    actions.push("removed stale promotion lock");
  }
  return actions.join(", ");
}

export async function runShortTermDreamingPromotionIfTriggered(params: {
  cleanedBody: string;
  nowMs?: number;
  pluginConfig?: Record<string, unknown>;
  trigger?: string;
  /** Agent whose heartbeat/cron turn triggered the sweep. */
  agentId?: string;
  workspaceDir?: string;
  cfg?: OpenClawConfig;
  config: ShortTermPromotionDreamingConfig;
  logger: Logger;
  subagent?: DreamingCompletion;
}): Promise<{ handled: true; reason: string; candidates?: number; applied?: number; failed?: number; degraded?: number } | undefined> {
  if (params.trigger !== "heartbeat" && params.trigger !== "cron") {
    return undefined;
  }
  if (!includesSystemEventToken(params.cleanedBody, DREAMING_SYSTEM_EVENT_TEXT)) {
    return undefined;
  }
  if (!params.config.enabled) {
    return { handled: true, reason: "memory-core: short-term dreaming disabled" };
  }

  const recencyHalfLifeDays = params.config.recencyHalfLifeDays;
  if (!params.workspaceDir || !params.agentId) throw new Error("A bound agent workspace is required");
  if (normalizeMemoryCoreWorkspaceKey(params.workspaceDir) !== params.agentId) throw new Error("Dream owner mismatch");
  const workspaces = [{ agentId: params.agentId, agentIds: [params.agentId], workspaceDir: params.workspaceDir }];
  if (params.config.limit === 0) {
    params.logger.info("memory-core: dreaming promotion skipped because limit=0.");
    return { handled: true, reason: "memory-core: short-term dreaming disabled by limit" };
  }

  if (params.config.verboseLogging) {
    params.logger.info(
      `memory-core: dreaming verbose enabled (cron=${params.config.cron}, limit=${params.config.limit}, minScore=${params.config.minScore.toFixed(3)}, minRecallCount=${params.config.minRecallCount}, minUniqueQueries=${params.config.minUniqueQueries}, recencyHalfLifeDays=${recencyHalfLifeDays}, maxAgeDays=${params.config.maxAgeDays ?? "none"}, workspaces=${workspaces.length}).`,
    );
  }

  let totalCandidates = 0;
  let totalApplied = 0;
  let failedWorkspaces = 0;
  let degradedNarratives = 0;
  let pendingNarratives = 0;
  const pluginConfig = params.pluginConfig;
  const detachNarratives = false; // All effects must settle before the canonical commit.
  const [
    { writeDeepDreamingReport },
    { appendFallbackNarrativeEntry, runDreamNarrative },
    { runDreamingSweepPhases },
    {
      applyShortTermPromotions,
      repairShortTermPromotionArtifacts,
      rankShortTermPromotionCandidates,
    },
  ] = await Promise.all([
    import("./dreaming-markdown.js"),
    import("./dreaming-narrative.js"),
    import("./dreaming-phases.js"),
    import("./short-term-promotion.js"),
  ]);
  for (const { agentId, agentIds, workspaceDir } of workspaces) {
    const sweepNowMs = params.nowMs ?? Date.now();
    try {
      const phaseResult = await runDreamingSweepPhases({
        agentId,
        workspaceDir,
        pluginConfig,
        cfg: params.cfg,
        logger: params.logger,
        subagent: params.subagent,
        detachNarratives,
        nowMs: sweepNowMs,
      });
      degradedNarratives += phaseResult?.degradedPhases ?? 0;
      pendingNarratives += phaseResult?.pendingNarratives ?? 0;
    } catch (err) {
      failedWorkspaces += 1;
      params.logger.error(
        `memory-core: dreaming sweep failed for workspace ${workspaceDir}: ${formatErrorMessage(err)}`,
      );
      continue;
    }

    try {
      const reportLines: string[] = [];
      const repair = await repairShortTermPromotionArtifacts({ workspaceDir });
      if (repair.changed) {
        params.logger.info(
          `memory-core: normalized recall artifacts before dreaming (${formatRepairSummary(repair)}) [workspace=${workspaceDir}].`,
        );
        reportLines.push(`- Repaired recall artifacts: ${formatRepairSummary(repair)}.`);
      }
      const candidates = await rankShortTermPromotionCandidates({
        workspaceDir,
        limit: params.config.limit,
        minScore: params.config.minScore,
        minRecallCount: params.config.minRecallCount,
        minUniqueQueries: params.config.minUniqueQueries,
        recencyHalfLifeDays,
        maxAgeDays: params.config.maxAgeDays,
        nowMs: sweepNowMs,
      });
      totalCandidates += candidates.length;
      reportLines.push(`- Ranked ${candidates.length} candidate(s) for durable promotion.`);
      if (params.config.verboseLogging) {
        const candidateSummary =
          candidates.length > 0
            ? candidates
                .map(
                  (candidate) =>
                    `${candidate.path}:${candidate.startLine}-${candidate.endLine} score=${candidate.score.toFixed(3)} signals=${candidate.signalCount} recalls=${candidate.recallCount} queries=${candidate.uniqueQueries} components={freq=${candidate.components.frequency.toFixed(3)},rel=${candidate.components.relevance.toFixed(3)},div=${candidate.components.diversity.toFixed(3)},rec=${candidate.components.recency.toFixed(3)},cons=${candidate.components.consolidation.toFixed(3)},concept=${candidate.components.conceptual.toFixed(3)}}`,
                )
                .join(" | ")
            : "none";
        params.logger.info(
          `memory-core: dreaming candidate details [workspace=${workspaceDir}] ${candidateSummary}`,
        );
      }
      const applied = await applyShortTermPromotions({
        agentId,
        workspaceAgentIds: agentIds,
        workspaceDir,
        candidates,
        limit: params.config.limit,
        minScore: params.config.minScore,
        minRecallCount: params.config.minRecallCount,
        minUniqueQueries: params.config.minUniqueQueries,
        maxAgeDays: params.config.maxAgeDays,
        maxPromotedSnippetTokens: params.config.maxPromotedSnippetTokens,
        maxPriorEntryLossFraction: params.config.maxPriorEntryLossFraction,
        consolidation: {
          ...(params.subagent ? { subagent: params.subagent } : {}),
          ...(params.config.execution?.model ? { model: params.config.execution.model } : {}),
          logger: params.logger,
        },
        timezone: params.config.timezone,
        nowMs: sweepNowMs,
      });
      totalApplied += applied.applied;
      reportLines.push(`- Promoted ${applied.applied} candidate(s) into MEMORY.md.`);
      if (params.config.verboseLogging) {
        const appliedSummary =
          applied.appliedCandidates.length > 0
            ? applied.appliedCandidates
                .map(
                  (candidate) =>
                    `${candidate.path}:${candidate.startLine}-${candidate.endLine} score=${candidate.score.toFixed(3)} signals=${candidate.signalCount} recalls=${candidate.recallCount}`,
                )
                .join(" | ")
            : "none";
        params.logger.info(
          `memory-core: dreaming applied details [workspace=${workspaceDir}] ${appliedSummary}`,
        );
      }
      await writeDeepDreamingReport({
        workspaceDir,
        bodyLines: reportLines,
        nowMs: sweepNowMs,
        timezone: params.config.timezone,
        storage: params.config.storage ?? { mode: "separate", separateReports: false },
      });
      // Generate dream diary narrative from promoted memories.
      if (candidates.length > 0 || applied.applied > 0) {
        const data: NarrativePhaseData = {
          phase: "deep",
          snippets: candidates.map((c) => c.snippet).filter(Boolean),
          promotions: applied.appliedCandidates.map((c) => c.snippet).filter(Boolean),
          sourceEntryKeys: [
            ...new Set([...candidates, ...applied.appliedCandidates].map((c) => c.key)),
          ],
        };
        if (!params.subagent) {
          await appendFallbackNarrativeEntry({
            workspaceDir,
            data,
            nowMs: sweepNowMs,
            timezone: params.config.timezone,
            logger: params.logger,
            reason: "subagent runtime is unavailable",
          });
        } else {
          const narrativeOutcome = await runDreamNarrative({
            agentId,
            subagent: params.subagent,
            workspaceDir,
            data,
            nowMs: sweepNowMs,
            timezone: params.config.timezone,
            model: params.config.execution?.model,
            logger: params.logger,
            detached: detachNarratives,
          });
          if (narrativeOutcome.status === "degraded") {
            degradedNarratives += 1;
          } else if (narrativeOutcome.status === "pending") {
            pendingNarratives += 1;
          }
        }
      }
    } catch (err) {
      failedWorkspaces += 1;
      const error = formatErrorMessage(err);
      params.logger.error(
        `memory-core: dreaming promotion failed for workspace ${workspaceDir}: ${error}`,
      );
      await appendFailedDreamingEvent({
        workspaceDir,
        phase: "deep",
        error,
        storageMode: params.config.storage?.mode ?? "separate",
        nowMs: sweepNowMs,
        logger: params.logger,
      });
    }
  }
  // A summary that reads identically whether the sweep worked or failed everywhere is how
  // a broken pipeline stays unnoticed; escalate when no workspace produced anything.
  const summary = `memory-core: dreaming promotion complete (workspaces=${workspaces.length}, candidates=${totalCandidates}, applied=${totalApplied}, failed=${failedWorkspaces}, degraded=${degradedNarratives}, narrativesPending=${pendingNarratives}).`;
  if (failedWorkspaces === workspaces.length || degradedNarratives > 0) {
    params.logger.warn(summary);
  } else {
    params.logger.info(summary);
  }

  return {
    handled: true,
    candidates: totalCandidates, applied: totalApplied, failed: failedWorkspaces, degraded: degradedNarratives,
    reason:
      degradedNarratives > 0
        ? "memory-core: short-term dreaming degraded"
        : "memory-core: short-term dreaming processed",
  };
}
