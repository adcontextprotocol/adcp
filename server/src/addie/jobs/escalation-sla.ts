/**
 * Escalation SLA enforcement.
 *
 * The admin dashboard can show overdue tickets, but visibility alone does not
 * close the loop. This hourly job re-surfaces overdue active escalations to
 * staff in the configured private escalation Slack channel, and occasionally
 * tells the requester the request is still open, with an alternate contact
 * path.
 *
 * Cadence (see `isStaffResurfaceDue` / `isRequesterNoteDue`):
 *
 * - Staff: once when the escalation first passes its SLA, then weekly while it
 *   stays overdue. Urgent and high escalations that are still `open`
 *   (not acknowledged) re-surface daily instead.
 * - Requester: one "still open" note once the escalation has passed its SLA
 *   and been quiet for 24 hours, then at most weekly, and never more than
 *   four in total (notes posted before this cadence existed count too).
 * - Any admin activity — an admin-authored update, a status change, a linked
 *   issue — restarts both clocks, so nobody is told a request is being
 *   ignored right after staff touched it.
 *
 * The job runs hourly; the cadence, not the schedule, sets how often anyone
 * hears about an escalation.
 */

import { createLogger } from '../../logger.js';
import { getClient } from '../../db/client.js';
import {
  addSystemEscalationUpdate,
  describeEscalationSla,
  ESCALATION_SLA_REQUESTER_NOTE_PREFIX,
  listEscalationsForSlaEnforcement,
  markEscalationSlaNotified,
  type EscalationSlaCandidate,
  type EscalationSlaState,
} from '../../db/escalation-db.js';
import { getEscalationChannel } from '../../db/system-settings-db.js';
import { sendChannelMessage, sendDirectMessage } from '../../slack/client.js';
import { sanitizeSlackLine } from '../../utils/slack-escape.js';

const logger = createLogger('escalation-sla');

const SUPPORT_EMAIL = 'support@agenticadvertising.org';

/** Re-surface pacing. Hours unless noted. */
export const ESCALATION_SLA_CADENCE = {
  /** Quiet period (since creation or the last admin activity) before the first requester note. */
  requesterFirstNoteHours: 24,
  /** Minimum gap between requester notes after the first. */
  requesterRepeatHours: 7 * 24,
  /** Most requester-visible "still open" notes one escalation ever gets. */
  requesterNoteCap: 4,
  /** Gap between staff re-surfaces after the first. */
  staffRepeatHours: 7 * 24,
  /** Gap between staff re-surfaces for urgent/high escalations nobody has acknowledged. */
  staffUnacknowledgedUrgentRepeatHours: 24,
} as const;

/**
 * Session-scoped advisory lock key for the SLA job. Prevents multi-process
 * deploys or overlapping scheduler ticks from selecting the same due
 * escalations and posting duplicate Slack follow-ups.
 */
const SLA_JOB_LOCK_ID = 8136735768681787317n;

export interface EscalationSlaJobOptions {
  limit?: number;
  now?: Date;
}

export interface EscalationSlaJobResult {
  scanned: number;
  admin_alerted: number;
  requester_updated: number;
  requester_dm_sent: number;
  /** Overdue escalations that already received the maximum requester notes. */
  requester_capped: number;
  skipped_no_channel: number;
  errors: number;
  locked_out?: boolean;
}

/** A timestamp as pg returns it, or epoch milliseconds. */
type DateLike = Date | string | number | null | undefined;

function toMs(value: DateLike): number | null {
  if (!value) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function hoursSince(start: DateLike, end: Date): number {
  const startMs = toMs(start);
  if (startMs === null) return 0;
  return Math.max(0, (end.getTime() - startMs) / (60 * 60 * 1000));
}

/** Latest of the given timestamps, ignoring missing ones. */
function latest(...values: DateLike[]): number | null {
  let best: number | null = null;
  for (const value of values) {
    const ms = toMs(value);
    if (ms !== null && (best === null || ms > best)) best = ms;
  }
  return best;
}

/**
 * Most recent sign that staff touched the escalation. `updated_at` moves on
 * status changes and issue links (admin actions) and on the creation-time
 * notification bookkeeping, never on SLA-job writes, which live in
 * addie_escalation_sla_notifications / addie_escalation_updates.
 */
function lastStaffActivityMs(escalation: EscalationSlaCandidate): number | null {
  return latest(escalation.created_at, escalation.updated_at, escalation.sla_last_admin_update_at);
}

function isUnacknowledgedUrgent(escalation: EscalationSlaCandidate): boolean {
  return (
    escalation.status === 'open' &&
    (escalation.priority === 'urgent' || escalation.priority === 'high')
  );
}

function staffRepeatHours(escalation: EscalationSlaCandidate): number {
  return isUnacknowledgedUrgent(escalation)
    ? ESCALATION_SLA_CADENCE.staffUnacknowledgedUrgentRepeatHours
    : ESCALATION_SLA_CADENCE.staffRepeatHours;
}

/**
 * Staff hear about an overdue escalation when it first passes its SLA, then
 * weekly (daily for urgent/high until acknowledged). Admin activity restarts
 * the clock.
 */
export function isStaffResurfaceDue(
  escalation: EscalationSlaCandidate,
  now: Date,
  sla: EscalationSlaState = describeEscalationSla(escalation, now),
): boolean {
  if (!sla.needs_follow_up) return false;
  const isFirst = !escalation.sla_admin_last_notified_at;
  const intervalHours = isFirst
    ? sla.threshold_hours ?? ESCALATION_SLA_CADENCE.staffRepeatHours
    : staffRepeatHours(escalation);
  const anchor = latest(lastStaffActivityMs(escalation), escalation.sla_admin_last_notified_at);
  if (anchor === null) return true;
  return hoursSince(anchor, now) >= intervalHours;
}

function requesterNoteCount(escalation: EscalationSlaCandidate): number {
  return Number(escalation.sla_requester_note_count) || 0;
}

/**
 * Requesters get one "still open" note once the escalation is past its SLA
 * and has been quiet for a day, then at most one a week, capped at
 * `requesterNoteCap`. Admin activity restarts the clock.
 */
export function isRequesterNoteDue(
  escalation: EscalationSlaCandidate,
  now: Date,
  sla: EscalationSlaState = describeEscalationSla(escalation, now),
): boolean {
  if (!sla.needs_follow_up) return false;
  const count = requesterNoteCount(escalation);
  if (count >= ESCALATION_SLA_CADENCE.requesterNoteCap) return false;
  const intervalHours = count === 0
    ? ESCALATION_SLA_CADENCE.requesterFirstNoteHours
    : ESCALATION_SLA_CADENCE.requesterRepeatHours;
  const anchor = latest(
    lastStaffActivityMs(escalation),
    escalation.sla_requester_last_note_at,
    escalation.sla_requester_last_notified_at,
  );
  if (anchor === null) return true;
  return hoursSince(anchor, now) >= intervalHours;
}

function formatAge(hours: number): string {
  if (hours < 24) return `${Math.round(hours)}h`;
  const days = Math.floor(hours / 24);
  const remainder = Math.round(hours % 24);
  return remainder > 0 ? `${days}d ${remainder}h` : `${days}d`;
}

function requesterLabel(escalation: EscalationSlaCandidate): string {
  return (
    escalation.user_display_name ||
    escalation.user_email ||
    escalation.user_slack_handle ||
    escalation.workos_user_id ||
    escalation.slack_user_id ||
    'Unknown'
  );
}

export function staffResurfaceText(
  escalation: EscalationSlaCandidate,
  now: Date,
  sla: EscalationSlaState = describeEscalationSla(escalation, now),
): string {
  const cadence = isUnacknowledgedUrgent(escalation)
    ? 'daily until acknowledged'
    : 'weekly while overdue';
  const lines = [
    `:rotating_light: *Escalation SLA follow-up needed: #${escalation.id}*`,
    '',
    `*Priority:* ${escalation.priority}`,
    `*Status:* ${escalation.status}`,
    `*Age:* ${formatAge(sla.age_hours)}${sla.label ? ` (${sla.label})` : ''}`,
    `*Requester:* ${sanitizeSlackLine(requesterLabel(escalation), 120)}`,
    `*Member follow-up notes so far:* ${requesterNoteCount(escalation)} of ${ESCALATION_SLA_CADENCE.requesterNoteCap}`,
    `*Re-surfaces:* ${cadence}`,
    '',
    `*Summary:* ${sanitizeSlackLine(escalation.summary || '', 500)}`,
    '',
    `<https://agenticadvertising.org/admin/escalations|Open escalation dashboard>`,
  ];
  if (escalation.thread_id) {
    lines.push(
      `<https://agenticadvertising.org/admin/addie?thread=${encodeURIComponent(escalation.thread_id)}|View Addie thread>`,
    );
  }
  return lines.join('\n');
}

function requesterUpdateText(escalation: EscalationSlaCandidate): string {
  return [
    `${ESCALATION_SLA_REQUESTER_NOTE_PREFIX}, and we re-surfaced it to the AgenticAdvertising.org team.`,
    `If this is blocking you, email ${SUPPORT_EMAIL} and include support request #${escalation.id}.`,
    'You can also add details or close the request from your dashboard.',
  ].join(' ');
}

export async function runEscalationSlaJob(
  options: EscalationSlaJobOptions = {},
): Promise<EscalationSlaJobResult> {
  const result: EscalationSlaJobResult = {
    scanned: 0,
    admin_alerted: 0,
    requester_updated: 0,
    requester_dm_sent: 0,
    requester_capped: 0,
    skipped_no_channel: 0,
    errors: 0,
  };

  const client = await getClient();
  let haveLock = false;
  try {
    const lockRes = await client.query<{ pg_try_advisory_lock: boolean }>(
      'SELECT pg_try_advisory_lock($1) AS pg_try_advisory_lock',
      [SLA_JOB_LOCK_ID.toString()],
    );
    haveLock = lockRes.rows[0]?.pg_try_advisory_lock === true;
    if (!haveLock) {
      logger.warn('escalation-sla: another run is already holding the advisory lock - refusing');
      result.locked_out = true;
      return result;
    }

    const now = options.now ?? new Date();
    const rows = await listEscalationsForSlaEnforcement(options.limit ?? 500, now);
    const channel = await getEscalationChannel();
    result.scanned = rows.length;

    for (const escalation of rows) {
      const sla = describeEscalationSla(escalation, now);
      const adminDue = isStaffResurfaceDue(escalation, now, sla);
      const requesterDue = isRequesterNoteDue(escalation, now, sla);
      if (
        sla.needs_follow_up &&
        requesterNoteCount(escalation) >= ESCALATION_SLA_CADENCE.requesterNoteCap
      ) {
        result.requester_capped += 1;
      }
      let adminNotified = false;
      let requesterNotified = false;

      if (adminDue) {
        if (!channel.channel_id) {
          result.skipped_no_channel += 1;
        } else {
          try {
            const threadTs = escalation.notification_channel_id === channel.channel_id
              ? escalation.notification_message_ts || undefined
              : undefined;
            const sent = await sendChannelMessage(
              channel.channel_id,
              {
                text: staffResurfaceText(escalation, now, sla),
                thread_ts: threadTs,
                // A thread reply alone is invisible in the channel, which is
                // how earlier re-surfaces went unnoticed. Broadcast it.
                reply_broadcast: threadTs ? true : undefined,
              },
              { requirePrivate: true },
            );
            if (sent.ok) {
              adminNotified = true;
              result.admin_alerted += 1;
            } else {
              result.errors += 1;
              logger.warn(
                { escalationId: escalation.id, channelId: channel.channel_id, error: sent.error },
                'Failed to send escalation SLA admin alert',
              );
            }
          } catch (err) {
            result.errors += 1;
            logger.warn({ err, escalationId: escalation.id }, 'Escalation SLA admin alert threw');
          }
        }
      }

      if (requesterDue) {
        const body = requesterUpdateText(escalation);
        try {
          const update = await addSystemEscalationUpdate(escalation.id, body, true);
          if (update) {
            requesterNotified = true;
            result.requester_updated += 1;
            if (escalation.slack_user_id) {
              const dm = await sendDirectMessage(escalation.slack_user_id, { text: body });
              if (dm.ok) result.requester_dm_sent += 1;
            }
          }
        } catch (err) {
          result.errors += 1;
          logger.warn({ err, escalationId: escalation.id }, 'Failed to write requester SLA update');
        }
      }

      if (adminNotified || requesterNotified) {
        await markEscalationSlaNotified(escalation.id, {
          admin: adminNotified,
          requester: requesterNotified,
        });
      }
    }

    if (
      result.admin_alerted > 0 ||
      result.requester_updated > 0 ||
      result.skipped_no_channel > 0 ||
      result.errors > 0
    ) {
      logger.info(result, 'Escalation SLA job completed');
    }

    return result;
  } finally {
    let destroyClient = false;
    if (haveLock) {
      try {
        const unlockRes = await client.query<{ pg_advisory_unlock: boolean }>(
          'SELECT pg_advisory_unlock($1) AS pg_advisory_unlock',
          [SLA_JOB_LOCK_ID.toString()],
        );
        destroyClient = unlockRes.rows[0]?.pg_advisory_unlock !== true;
        if (destroyClient) {
          logger.warn('escalation-sla: advisory unlock returned false - destroying client');
        }
      } catch (err) {
        destroyClient = true;
        logger.warn({ err }, 'escalation-sla: failed to release advisory lock - destroying client');
      }
    }
    client.release(destroyClient);
  }
}
