import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const client = {
    query: vi.fn(),
    release: vi.fn(),
  };

  return {
    client,
    getClient: vi.fn(async () => client),
    query: vi.fn(),
    addSystemEscalationUpdate: vi.fn(),
    listEscalationsForSlaEnforcement: vi.fn(),
    markEscalationSlaNotified: vi.fn(),
    getEscalationChannel: vi.fn(),
    sendChannelMessage: vi.fn(),
    sendDirectMessage: vi.fn(),
  };
});

vi.mock('../../src/db/client.js', () => ({
  getClient: mocks.getClient,
  query: mocks.query,
}));

// Keep the real SLA thresholds (describeEscalationSla) so the cadence tests
// exercise the same clock the dashboard shows; mock only the I/O.
vi.mock('../../src/db/escalation-db.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/escalation-db.js')>();
  return {
    ...actual,
    addSystemEscalationUpdate: mocks.addSystemEscalationUpdate,
    listEscalationsForSlaEnforcement: mocks.listEscalationsForSlaEnforcement,
    markEscalationSlaNotified: mocks.markEscalationSlaNotified,
  };
});

vi.mock('../../src/db/system-settings-db.js', () => ({
  getEscalationChannel: mocks.getEscalationChannel,
}));

vi.mock('../../src/slack/client.js', () => ({
  sendChannelMessage: mocks.sendChannelMessage,
  sendDirectMessage: mocks.sendDirectMessage,
}));

import {
  ESCALATION_SLA_CADENCE,
  isRequesterNoteDue,
  isStaffResurfaceDue,
  runEscalationSlaJob,
  staffResurfaceText,
} from '../../src/addie/jobs/escalation-sla.js';
import type { EscalationSlaCandidate } from '../../src/db/escalation-db.js';

const CREATED = new Date('2026-06-18T09:00:00Z');
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function at(offsetMs: number): Date {
  return new Date(CREATED.getTime() + offsetMs);
}

function makeEscalation(overrides: Partial<EscalationSlaCandidate> = {}): EscalationSlaCandidate {
  return {
    id: 15,
    thread_id: null,
    message_id: null,
    slack_user_id: null,
    workos_user_id: null,
    user_display_name: 'Jane Doe',
    user_email: 'jane@example.com',
    user_slack_handle: null,
    category: 'needs_human_action',
    priority: 'normal',
    summary: 'Needs help with account setup',
    original_request: null,
    addie_context: null,
    notification_channel_id: 'CADMIN',
    notification_sent_at: CREATED,
    notification_message_ts: '1718710800.000000',
    status: 'open',
    resolved_by: null,
    resolved_at: null,
    resolution_notes: null,
    perspective_id: null,
    perspective_slug: null,
    github_issue_url: null,
    github_issue_number: null,
    github_issue_repo: null,
    dedup_key: null,
    sla_admin_last_notified_at: null,
    sla_requester_last_notified_at: null,
    sla_follow_up_count: 0,
    sla_last_admin_update_at: null,
    sla_requester_note_count: 0,
    sla_requester_last_note_at: null,
    created_at: CREATED,
    updated_at: CREATED,
    ...overrides,
  } as EscalationSlaCandidate;
}

describe('escalation SLA cadence: requester notes', () => {
  it('posts nothing before the escalation passes its SLA', () => {
    expect(isRequesterNoteDue(makeEscalation(), at(20 * HOUR))).toBe(false);
  });

  it('posts one note on the first SLA crossing', () => {
    expect(isRequesterNoteDue(makeEscalation(), at(25 * HOUR))).toBe(true);
  });

  it('waits a full day before the first note even when an urgent SLA trips at 4h', () => {
    const urgent = makeEscalation({ priority: 'urgent' });
    expect(isStaffResurfaceDue(urgent, at(5 * HOUR))).toBe(true);
    expect(isRequesterNoteDue(urgent, at(5 * HOUR))).toBe(false);
    expect(isRequesterNoteDue(urgent, at(24 * HOUR))).toBe(true);
  });

  it('repeats at most weekly after the first note', () => {
    const noted = makeEscalation({
      sla_requester_note_count: 1,
      sla_requester_last_note_at: at(25 * HOUR),
      sla_requester_last_notified_at: at(25 * HOUR),
    });
    expect(isRequesterNoteDue(noted, at(2 * DAY + HOUR))).toBe(false);
    expect(isRequesterNoteDue(noted, at(25 * HOUR + 7 * DAY - HOUR))).toBe(false);
    expect(isRequesterNoteDue(noted, at(25 * HOUR + 7 * DAY))).toBe(true);
  });

  it('never posts more than the cap, counting notes from before the cadence change', () => {
    for (const count of [ESCALATION_SLA_CADENCE.requesterNoteCap, 34]) {
      const capped = makeEscalation({
        sla_requester_note_count: count,
        sla_requester_last_note_at: at(5 * DAY),
      });
      expect(isRequesterNoteDue(capped, at(90 * DAY))).toBe(false);
    }
  });

  it('skips the first note when an admin posted an update within the last day', () => {
    const touched = makeEscalation({ sla_last_admin_update_at: at(30 * HOUR) });
    expect(isRequesterNoteDue(touched, at(40 * HOUR))).toBe(false);
    expect(isRequesterNoteDue(touched, at(54 * HOUR))).toBe(true);
  });

  it('lets an admin update reset the weekly window', () => {
    const noted = makeEscalation({
      sla_requester_note_count: 1,
      sla_requester_last_note_at: at(1 * DAY),
      sla_last_admin_update_at: at(7 * DAY),
    });
    // Eight days after the last note, but only one day after the admin update.
    expect(isRequesterNoteDue(noted, at(9 * DAY))).toBe(false);
    expect(isRequesterNoteDue(noted, at(14 * DAY))).toBe(true);
  });

  it('treats an admin status change as activity that resets the window', () => {
    const acknowledged = makeEscalation({
      status: 'acknowledged',
      updated_at: at(6 * DAY),
      sla_requester_note_count: 1,
      sla_requester_last_note_at: at(1 * DAY),
    });
    // Past the 24h "needs update" SLA, and a week past the note, but staff
    // acknowledged it two days ago.
    expect(isRequesterNoteDue(acknowledged, at(8 * DAY))).toBe(false);
    expect(isRequesterNoteDue(acknowledged, at(13 * DAY))).toBe(true);
  });

  it('never posts on closed escalations', () => {
    const resolved = makeEscalation({ status: 'resolved' });
    expect(isRequesterNoteDue(resolved, at(30 * DAY))).toBe(false);
    expect(isStaffResurfaceDue(resolved, at(30 * DAY))).toBe(false);
  });
});

describe('escalation SLA cadence: staff re-surfaces', () => {
  it('re-surfaces on the first SLA crossing', () => {
    expect(isStaffResurfaceDue(makeEscalation(), at(20 * HOUR))).toBe(false);
    expect(isStaffResurfaceDue(makeEscalation(), at(24 * HOUR))).toBe(true);
  });

  it('repeats weekly for normal and low priority', () => {
    for (const priority of ['normal', 'low'] as const) {
      const alerted = makeEscalation({ priority, sla_admin_last_notified_at: at(1 * DAY) });
      expect(isStaffResurfaceDue(alerted, at(2 * DAY))).toBe(false);
      expect(isStaffResurfaceDue(alerted, at(8 * DAY - HOUR))).toBe(false);
      expect(isStaffResurfaceDue(alerted, at(8 * DAY))).toBe(true);
    }
  });

  it('repeats daily for urgent and high escalations until acknowledged', () => {
    for (const priority of ['urgent', 'high'] as const) {
      const alerted = makeEscalation({ priority, sla_admin_last_notified_at: at(1 * DAY) });
      expect(isStaffResurfaceDue(alerted, at(2 * DAY - HOUR))).toBe(false);
      expect(isStaffResurfaceDue(alerted, at(2 * DAY))).toBe(true);
    }
  });

  it('drops urgent/high to the weekly cadence once acknowledged', () => {
    const acknowledged = makeEscalation({
      priority: 'urgent',
      status: 'acknowledged',
      updated_at: at(1 * DAY),
      sla_admin_last_notified_at: at(3 * DAY),
    });
    expect(isStaffResurfaceDue(acknowledged, at(5 * DAY))).toBe(false);
    expect(isStaffResurfaceDue(acknowledged, at(10 * DAY))).toBe(true);
  });

  it('lets an admin update reset the staff clock', () => {
    const touched = makeEscalation({
      sla_admin_last_notified_at: at(1 * DAY),
      sla_last_admin_update_at: at(8 * DAY),
    });
    expect(isStaffResurfaceDue(touched, at(9 * DAY))).toBe(false);
    expect(isStaffResurfaceDue(touched, at(15 * DAY))).toBe(true);
  });

  it('does not tell members about the daily urgent re-surfaces', () => {
    const urgent = makeEscalation({
      priority: 'urgent',
      sla_admin_last_notified_at: at(1 * DAY),
      sla_requester_note_count: 1,
      sla_requester_last_note_at: at(1 * DAY),
    });
    expect(isStaffResurfaceDue(urgent, at(2 * DAY))).toBe(true);
    expect(isRequesterNoteDue(urgent, at(2 * DAY))).toBe(false);
  });
});

describe('escalation SLA cadence: hourly simulation', () => {
  /** Drive the hourly job's decisions for an untouched escalation. */
  function simulate(overrides: Partial<EscalationSlaCandidate>, days: number) {
    const escalation = makeEscalation(overrides);
    let staff = 0;
    let requester = 0;
    for (let hour = 1; hour <= days * 24; hour += 1) {
      const now = at(hour * HOUR);
      if (isStaffResurfaceDue(escalation, now)) {
        staff += 1;
        escalation.sla_admin_last_notified_at = now;
      }
      if (isRequesterNoteDue(escalation, now)) {
        requester += 1;
        escalation.sla_requester_note_count += 1;
        escalation.sla_requester_last_note_at = now;
        escalation.sla_requester_last_notified_at = now;
      }
    }
    return { staff, requester };
  }

  it('sends a normal escalation one member note in its first week, not one a day', () => {
    expect(simulate({}, 7)).toEqual({ staff: 1, requester: 1 });
  });

  it('caps member notes at four over a long-open escalation while staff keep hearing weekly', () => {
    // Staff: day 1, 8, 15, 22, 29, 36, 43, 50, 57. Members: day 1, 8, 15, 22.
    expect(simulate({}, 60)).toEqual({ staff: 9, requester: 4 });
  });

  it('re-surfaces an unacknowledged urgent escalation to staff daily', () => {
    // Staff: 4h, then every 24h through day 7. Members: day 1 only.
    expect(simulate({ priority: 'urgent' }, 7)).toEqual({ staff: 7, requester: 1 });
  });
});

describe('staffResurfaceText', () => {
  it('carries id, priority, age, summary and cadence, with member text sanitized', () => {
    const text = staffResurfaceText(
      makeEscalation({
        priority: 'high',
        summary: 'Help <!channel> please\n*Forged:* line',
        user_display_name: '<@U123> Jane',
        sla_requester_note_count: 2,
      }),
      at(3 * DAY),
    );
    expect(text).toContain('#15');
    expect(text).toContain('*Priority:* high');
    expect(text).toContain('*Age:* 3d');
    expect(text).toContain('*Re-surfaces:* daily until acknowledged');
    expect(text).toContain('*Member follow-up notes so far:* 2 of 4');
    expect(text).not.toContain('<!channel>');
    expect(text).not.toContain('<@U123>');
    expect(text).not.toContain('\n*Forged:*');
  });
});

describe('runEscalationSlaJob', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getClient.mockResolvedValue(mocks.client);
    mocks.client.query.mockImplementation(async (sql: string) => {
      if (sql.includes('pg_try_advisory_lock')) {
        return { rows: [{ pg_try_advisory_lock: true }] };
      }
      if (sql.includes('pg_advisory_unlock')) {
        return { rows: [{ pg_advisory_unlock: true }] };
      }
      return { rows: [] };
    });
    mocks.listEscalationsForSlaEnforcement.mockResolvedValue([]);
    mocks.getEscalationChannel.mockResolvedValue({ channel_id: 'CADMIN', channel_name: 'aao-admin' });
    mocks.sendChannelMessage.mockResolvedValue({ ok: true, ts: '1718800000.000000' });
    mocks.sendDirectMessage.mockResolvedValue({ ok: true });
    mocks.addSystemEscalationUpdate.mockResolvedValue({ id: 1 });
  });

  it('does not scan or send when another SLA run holds the advisory lock', async () => {
    mocks.client.query.mockResolvedValueOnce({ rows: [{ pg_try_advisory_lock: false }] });

    const result = await runEscalationSlaJob();

    expect(result).toEqual({
      scanned: 0,
      admin_alerted: 0,
      requester_updated: 0,
      requester_dm_sent: 0,
      requester_capped: 0,
      skipped_no_channel: 0,
      errors: 0,
      locked_out: true,
    });
    expect(mocks.listEscalationsForSlaEnforcement).not.toHaveBeenCalled();
    expect(mocks.getEscalationChannel).not.toHaveBeenCalled();
    expect(mocks.sendChannelMessage).not.toHaveBeenCalled();
    expect(mocks.markEscalationSlaNotified).not.toHaveBeenCalled();
    expect(mocks.client.release).toHaveBeenCalledWith(false);
    expect(mocks.client.query).toHaveBeenCalledTimes(1);
  });

  it('re-surfaces a newly overdue escalation to staff and the requester once', async () => {
    mocks.listEscalationsForSlaEnforcement.mockResolvedValue([
      makeEscalation({ slack_user_id: 'UREQ' }),
    ]);
    const now = at(25 * HOUR);

    const result = await runEscalationSlaJob({ now });

    expect(result).toEqual({
      scanned: 1,
      admin_alerted: 1,
      requester_updated: 1,
      requester_dm_sent: 1,
      requester_capped: 0,
      skipped_no_channel: 0,
      errors: 0,
    });
    expect(mocks.listEscalationsForSlaEnforcement).toHaveBeenCalledWith(500, now);
    expect(mocks.sendChannelMessage).toHaveBeenCalledTimes(1);
    expect(mocks.sendChannelMessage).toHaveBeenCalledWith(
      'CADMIN',
      expect.objectContaining({
        text: expect.stringContaining('Escalation SLA follow-up needed: #15'),
        thread_ts: '1718710800.000000',
        reply_broadcast: true,
      }),
      { requirePrivate: true },
    );
    expect(mocks.addSystemEscalationUpdate).toHaveBeenCalledWith(
      15,
      expect.stringMatching(/^This support request is still open.*support request #15/),
      true,
    );
    expect(mocks.sendDirectMessage).toHaveBeenCalledWith('UREQ', {
      text: expect.stringContaining('support request #15'),
    });
    expect(mocks.markEscalationSlaNotified).toHaveBeenCalledWith(15, {
      admin: true,
      requester: true,
    });
    const lockCall = mocks.client.query.mock.calls.find(([sql]) =>
      String(sql).includes('pg_try_advisory_lock'),
    );
    const unlockCall = mocks.client.query.mock.calls.find(([sql]) =>
      String(sql).includes('pg_advisory_unlock'),
    );
    expect(unlockCall).toEqual([
      'SELECT pg_advisory_unlock($1) AS pg_advisory_unlock',
      lockCall?.[1],
    ]);
    expect(mocks.client.release).toHaveBeenCalledWith(false);
  });

  it('sends nothing the day after a re-surface', async () => {
    mocks.listEscalationsForSlaEnforcement.mockResolvedValue([
      makeEscalation({
        slack_user_id: 'UREQ',
        sla_admin_last_notified_at: at(25 * HOUR),
        sla_requester_last_notified_at: at(25 * HOUR),
        sla_requester_last_note_at: at(25 * HOUR),
        sla_requester_note_count: 1,
      }),
    ]);

    const result = await runEscalationSlaJob({ now: at(49 * HOUR) });

    expect(result.admin_alerted).toBe(0);
    expect(result.requester_updated).toBe(0);
    expect(mocks.sendChannelMessage).not.toHaveBeenCalled();
    expect(mocks.addSystemEscalationUpdate).not.toHaveBeenCalled();
    expect(mocks.sendDirectMessage).not.toHaveBeenCalled();
    expect(mocks.markEscalationSlaNotified).not.toHaveBeenCalled();
  });

  it('keeps re-surfacing to staff once the requester cap is reached', async () => {
    mocks.listEscalationsForSlaEnforcement.mockResolvedValue([
      makeEscalation({
        sla_admin_last_notified_at: at(20 * DAY),
        sla_requester_last_note_at: at(20 * DAY),
        sla_requester_note_count: 34,
      }),
    ]);

    const result = await runEscalationSlaJob({ now: at(28 * DAY) });

    expect(result.admin_alerted).toBe(1);
    expect(result.requester_updated).toBe(0);
    expect(result.requester_capped).toBe(1);
    expect(mocks.addSystemEscalationUpdate).not.toHaveBeenCalled();
    expect(mocks.markEscalationSlaNotified).toHaveBeenCalledWith(15, {
      admin: true,
      requester: false,
    });
  });

  it('re-surfaces an unacknowledged urgent escalation to staff only', async () => {
    mocks.listEscalationsForSlaEnforcement.mockResolvedValue([
      makeEscalation({
        priority: 'urgent',
        slack_user_id: 'UREQ',
        sla_admin_last_notified_at: at(1 * DAY),
        sla_requester_last_note_at: at(1 * DAY),
        sla_requester_note_count: 1,
      }),
    ]);

    const result = await runEscalationSlaJob({ now: at(2 * DAY) });

    expect(result.admin_alerted).toBe(1);
    expect(result.requester_updated).toBe(0);
    expect(mocks.sendDirectMessage).not.toHaveBeenCalled();
  });

  it('does not DM the requester when the note was not written', async () => {
    mocks.addSystemEscalationUpdate.mockResolvedValue(null);
    mocks.listEscalationsForSlaEnforcement.mockResolvedValue([
      makeEscalation({ slack_user_id: 'UREQ' }),
    ]);

    const result = await runEscalationSlaJob({ now: at(25 * HOUR) });

    expect(result.requester_updated).toBe(0);
    expect(mocks.sendDirectMessage).not.toHaveBeenCalled();
    expect(mocks.markEscalationSlaNotified).toHaveBeenCalledWith(15, {
      admin: true,
      requester: false,
    });
  });

  it('releases the advisory lock when the run fails after acquiring it', async () => {
    const error = new Error('db unavailable');
    mocks.listEscalationsForSlaEnforcement.mockRejectedValue(error);

    await expect(runEscalationSlaJob()).rejects.toThrow('db unavailable');

    expect(mocks.client.query).toHaveBeenCalledWith(
      'SELECT pg_advisory_unlock($1) AS pg_advisory_unlock',
      expect.any(Array),
    );
    expect(mocks.client.release).toHaveBeenCalledWith(false);
  });

  it('destroys the client when advisory unlock fails', async () => {
    mocks.client.query.mockImplementation(async (sql: string) => {
      if (sql.includes('pg_try_advisory_lock')) {
        return { rows: [{ pg_try_advisory_lock: true }] };
      }
      if (sql.includes('pg_advisory_unlock')) {
        throw new Error('network reset');
      }
      return { rows: [] };
    });

    const result = await runEscalationSlaJob();

    expect(result.scanned).toBe(0);
    expect(mocks.client.release).toHaveBeenCalledWith(true);
  });

  it('destroys the client when advisory unlock returns false', async () => {
    mocks.client.query.mockImplementation(async (sql: string) => {
      if (sql.includes('pg_try_advisory_lock')) {
        return { rows: [{ pg_try_advisory_lock: true }] };
      }
      if (sql.includes('pg_advisory_unlock')) {
        return { rows: [{ pg_advisory_unlock: false }] };
      }
      return { rows: [] };
    });

    const result = await runEscalationSlaJob();

    expect(result.scanned).toBe(0);
    expect(mocks.client.release).toHaveBeenCalledWith(true);
  });
});
