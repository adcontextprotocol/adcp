import { query } from './client.js';
import { DURABLE_HANDLER_OUTCOME_TOOLS } from '../addie/side-effect-claims.js';
import { DURABLE_RESERVATION_RESULT } from '../certification/durable-outcome-reconciliation.js';

// ============== Types ==============

export interface ConversationStats {
  total_threads: number;
  total_messages: number;
  unique_users: number;
  by_channel: Record<string, number>;
  avg_rating: number | null;
  sentiment_breakdown: Record<string, number>;
  outcome_breakdown: Record<string, number>;
  escalation_count: number;
  escalation_by_category: Record<string, number>;
  /** Number of assistant responses included in avg_rating. */
  rated_response_count?: number;
  /** Number of risk-weighted threads sent to the analysis model. */
  sampled_thread_count?: number;
  /** Deduplicated failed tool executions observed in persisted conversations. */
  tool_failure_count?: number;
  tool_failures_by_name?: Record<string, number>;
  tool_failure_thread_ids?: Record<string, string[]>;
  /** Local non-empty fallback responses emitted after an empty provider response. */
  empty_response_fallback_count?: number;
  empty_response_fallback_thread_ids?: string[];
  /** Browser turns that remained interrupted at report generation time. */
  unrecovered_interruption_count?: number;
  unrecovered_interruption_thread_ids?: string[];
  /** Per-tool outcomes for the certification write tools, keyed by tool name. */
  certification_writes?: CertificationWriteStats;
}

/**
 * Weekly outcome counts for one certification write tool. Each logical call
 * lands in exactly one outcome bucket, so
 * `calls = saved + gate_rejections + unsaved_writes + unknown_outcomes`.
 */
export interface CertificationWriteToolStats {
  calls: number;
  /** The handler returned normally and wrote (or found it already written). */
  saved: number;
  /** The handler returned a definitive refusal before writing (e.g. NOT COMPLETED). */
  gate_rejections: number;
  /**
   * The executor returned an error without a handler outcome: blocked before
   * dispatch, or the handler threw. The learner's progress was not saved.
   */
  unsaved_writes: number;
  /** A dispatch reservation with no later result: the turn died mid-write. */
  unknown_outcomes: number;
  /** Up to three threads with an unsaved write or unknown outcome. */
  thread_ids: string[];
}

export type CertificationWriteStats = Record<string, CertificationWriteToolStats>;

interface EvidenceBackedInsight {
  /** Sampled thread IDs that directly support this conclusion. */
  evidence_thread_ids?: string[];
}

export interface QuestionTheme extends EvidenceBackedInsight {
  theme: string;
  sample_count: number;
  description: string;
  example_questions: string[];
}

export interface DocumentationGap extends EvidenceBackedInsight {
  topic: string;
  evidence: string;
  suggested_action: string;
}

export interface TrainingGap extends EvidenceBackedInsight {
  topic: string;
  evidence: string;
  suggested_module: string;
}

export interface AddieImprovement extends EvidenceBackedInsight {
  area: string;
  evidence: string;
  suggested_fix: string;
  severity: 'low' | 'medium' | 'high';
}

export interface EscalationPattern extends EvidenceBackedInsight {
  pattern: string;
  count: number;
  root_cause: string;
  suggested_action: string;
}

export interface ConversationAnalysis {
  executive_summary: string;
  executive_summary_evidence_thread_ids?: string[];
  question_themes: QuestionTheme[];
  documentation_gaps: DocumentationGap[];
  training_gaps: TrainingGap[];
  addie_improvements: AddieImprovement[];
  escalation_patterns: EscalationPattern[];
}

export interface ConversationInsightsRecord {
  id: number;
  week_start: Date;
  week_end: Date;
  status: 'generated' | 'posted' | 'failed';
  stats: ConversationStats;
  analysis: ConversationAnalysis;
  model_used: string | null;
  tokens_input: number | null;
  tokens_output: number | null;
  latency_ms: number | null;
  slack_channel_id: string | null;
  slack_message_ts: string | null;
  created_at: Date;
}

// ============== Operations ==============

/**
 * Weekly per-tool outcome signal for the certification write tools.
 *
 * Every mutation first persists a reservation row whose tool result is
 * DURABLE_RESERVATION_RESULT with is_error=true. Those rows are not failures:
 * a reservation counts only when no later result for the same call exists in
 * its thread (an unknown outcome). Executor results are deduplicated per
 * request, because a streamed turn stores the same call in a hidden
 * checkpoint row and again on the final assistant message; a call retried in
 * the same request takes its best outcome.
 */
export async function gatherCertificationWriteStats(
  weekStart: Date,
  weekEnd: Date,
): Promise<CertificationWriteStats> {
  const result = await query<{
    name: string;
    calls: string;
    saved: string;
    gate_rejections: string;
    unsaved_writes: string;
    unknown_outcomes: string;
    thread_ids: string[] | null;
  }>(
    `WITH write_calls AS (
       SELECT
         m.thread_id,
         COALESCE(m.client_request_id::text, m.message_id::text) AS request_id,
         m.sequence_number,
         tool->>'name' AS name,
         tool->'input' AS input,
         CASE
           WHEN tool->>'result' = $4 THEN 'reserved'
           WHEN tool->>'durable_outcome' = 'known' AND tool->>'is_error' = 'true' THEN 'gate_rejected'
           WHEN tool->>'is_error' = 'true' THEN 'unsaved'
           ELSE 'saved'
         END AS outcome
       FROM addie_thread_messages m
       JOIN addie_threads t ON t.thread_id = m.thread_id
       CROSS JOIN LATERAL jsonb_array_elements(COALESCE(m.tool_calls, '[]'::jsonb)) AS tool
       WHERE t.started_at >= $1 AND t.started_at < $2
         AND t.is_rehearsal IS NOT TRUE
         AND m.created_at >= $1 AND m.created_at < $2
         AND tool->>'name' = ANY($3::text[])
     ),
     receipts AS (
       SELECT
         thread_id,
         request_id,
         name,
         input,
         CASE
           WHEN bool_or(outcome = 'saved') THEN 'saved'
           WHEN bool_or(outcome = 'gate_rejected') THEN 'gate_rejected'
           ELSE 'unsaved'
         END AS outcome
       FROM write_calls
       WHERE outcome <> 'reserved'
       GROUP BY thread_id, request_id, name, input
     ),
     orphaned AS (
       SELECT DISTINCT reservation.thread_id, reservation.request_id, reservation.name, reservation.input,
         'unknown' AS outcome
       FROM write_calls reservation
       WHERE reservation.outcome = 'reserved'
         AND NOT EXISTS (
           SELECT 1
           FROM addie_thread_messages later
           CROSS JOIN LATERAL jsonb_array_elements(COALESCE(later.tool_calls, '[]'::jsonb)) AS later_call
           WHERE later.thread_id = reservation.thread_id
             AND later.sequence_number > reservation.sequence_number
             AND later_call->>'name' = reservation.name
             AND later_call->'input' = reservation.input
             AND later_call->>'result' IS DISTINCT FROM $4
         )
     ),
     calls AS (
       SELECT thread_id, name, outcome FROM receipts
       UNION ALL
       SELECT thread_id, name, outcome FROM orphaned
     )
     SELECT
       name,
       COUNT(*) AS calls,
       COUNT(*) FILTER (WHERE outcome = 'saved') AS saved,
       COUNT(*) FILTER (WHERE outcome = 'gate_rejected') AS gate_rejections,
       COUNT(*) FILTER (WHERE outcome = 'unsaved') AS unsaved_writes,
       COUNT(*) FILTER (WHERE outcome = 'unknown') AS unknown_outcomes,
       ARRAY(
         SELECT DISTINCT failed.thread_id::text
         FROM calls failed
         WHERE failed.name = calls.name
           AND failed.outcome IN ('unsaved', 'unknown')
         LIMIT 3
       ) AS thread_ids
     FROM calls
     GROUP BY name
     ORDER BY name`,
    [weekStart, weekEnd, [...DURABLE_HANDLER_OUTCOME_TOOLS], DURABLE_RESERVATION_RESULT],
  );

  const stats: CertificationWriteStats = {};
  for (const row of result.rows) {
    stats[row.name] = {
      calls: parseInt(row.calls, 10),
      saved: parseInt(row.saved, 10),
      gate_rejections: parseInt(row.gate_rejections, 10),
      unsaved_writes: parseInt(row.unsaved_writes, 10),
      unknown_outcomes: parseInt(row.unknown_outcomes, 10),
      thread_ids: row.thread_ids ?? [],
    };
  }
  return stats;
}

/**
 * Create a new insight record. Returns null if one already exists for this week.
 */
export async function createInsight(
  weekStart: string,
  weekEnd: string,
  stats: ConversationStats,
  analysis: ConversationAnalysis,
  llmMeta: { model: string; tokensInput?: number; tokensOutput?: number; latencyMs?: number },
): Promise<ConversationInsightsRecord | null> {
  const result = await query<ConversationInsightsRecord>(
    `INSERT INTO conversation_insights (week_start, week_end, stats, analysis, model_used, tokens_input, tokens_output, latency_ms)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (week_start) DO NOTHING
     RETURNING *`,
    [
      weekStart,
      weekEnd,
      JSON.stringify(stats),
      JSON.stringify(analysis),
      llmMeta.model,
      llmMeta.tokensInput ?? null,
      llmMeta.tokensOutput ?? null,
      llmMeta.latencyMs ?? null,
    ],
  );
  return result.rows[0] || null;
}

/**
 * Get an insight by its week start date (YYYY-MM-DD)
 */
export async function getInsightByWeek(weekStart: string): Promise<ConversationInsightsRecord | null> {
  const result = await query<ConversationInsightsRecord>(
    `SELECT * FROM conversation_insights WHERE week_start = $1`,
    [weekStart],
  );
  return result.rows[0] || null;
}

/**
 * Mark an insight as posted to Slack
 */
export async function markPosted(id: number, channelId: string, messageTs: string): Promise<void> {
  await query(
    `UPDATE conversation_insights
     SET status = 'posted', slack_channel_id = $2, slack_message_ts = $3
     WHERE id = $1`,
    [id, channelId, messageTs],
  );
}

/**
 * Mark an insight as failed
 */
export async function markFailed(id: number): Promise<void> {
  await query(
    `UPDATE conversation_insights SET status = 'failed' WHERE id = $1`,
    [id],
  );
}

/**
 * List recent insights, newest first
 */
export async function listInsights(limit: number = 12): Promise<ConversationInsightsRecord[]> {
  const result = await query<ConversationInsightsRecord>(
    `SELECT * FROM conversation_insights ORDER BY week_start DESC LIMIT $1`,
    [limit],
  );
  return result.rows;
}
