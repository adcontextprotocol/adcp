/**
 * Integration test for the SLA job's candidate query. The cadence rules live
 * in the job (unit-tested in escalation-sla.test.ts); this checks the history
 * the query hands it: prior "still open" notes counted by prefix, the latest
 * admin-authored update, and the SLA-crossing filter.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Pool } from 'pg';
import { initializeDatabase, closeDatabase } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import {
  createEscalation,
  ESCALATION_SLA_REQUESTER_NOTE_PREFIX,
  listEscalationsForSlaEnforcement,
  updateEscalationStatus,
} from '../../src/db/escalation-db.js';

const MARKER = `sla-candidates-${process.pid}-${Date.now()}`;
const HOUR = 60 * 60 * 1000;

describe('listEscalationsForSlaEnforcement', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = initializeDatabase({
      connectionString:
        process.env.DATABASE_URL || 'postgresql://adcp:localdev@localhost:5432/adcp_test',
    });
    await runMigrations();
  }, 60_000);

  afterAll(async () => {
    await pool.query('DELETE FROM addie_escalations WHERE summary LIKE $1', [`${MARKER}%`]);
    await closeDatabase();
  });

  async function candidatesAt(now: Date) {
    const rows = await listEscalationsForSlaEnforcement(500, now);
    return rows.filter((row) => row.summary.startsWith(MARKER));
  }

  it('returns only escalations past their SLA at the given time', async () => {
    const normal = await createEscalation({
      category: 'needs_human_action',
      summary: `${MARKER} normal`,
    });
    const urgent = await createEscalation({
      category: 'needs_human_action',
      priority: 'urgent',
      summary: `${MARKER} urgent`,
    });
    const resolved = await createEscalation({
      category: 'needs_human_action',
      summary: `${MARKER} resolved`,
    });
    await updateEscalationStatus(resolved.id, 'resolved', 'test');
    const created = new Date(normal.created_at).getTime();

    const early = await candidatesAt(new Date(created + 5 * HOUR));
    expect(early.map((row) => row.id)).toEqual([urgent.id]);

    const later = await candidatesAt(new Date(created + 25 * HOUR));
    expect(later.map((row) => row.id).sort()).toEqual([normal.id, urgent.id].sort());
    const normalRow = later.find((row) => row.id === normal.id)!;
    expect(normalRow.sla_requester_note_count).toBe(0);
    expect(normalRow.sla_requester_last_note_at).toBeNull();
    expect(normalRow.sla_last_admin_update_at).toBeNull();
  });

  it('counts prior still-open notes and finds the latest admin update', async () => {
    const escalation = await createEscalation({
      category: 'needs_human_action',
      summary: `${MARKER} history`,
    });
    const created = new Date(escalation.created_at).getTime();
    const insert = (authorType: string, body: string, visible: boolean, at: number) =>
      pool.query(
        `INSERT INTO addie_escalation_updates
           (escalation_id, author_type, body, visible_to_requester, created_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [escalation.id, authorType, body, visible, new Date(at)],
      );

    const note = `${ESCALATION_SLA_REQUESTER_NOTE_PREFIX}, and we re-surfaced it.`;
    await insert('system', note, true, created + 24 * HOUR);
    await insert('system', note, true, created + 48 * HOUR);
    // Not counted: internal system note, and a visible system note with other text.
    await insert('system', note, false, created + 60 * HOUR);
    await insert('system', 'Linked to a tracking issue.', true, created + 61 * HOUR);
    await insert('admin', 'Looking into this.', true, created + 30 * HOUR);
    await insert('admin', 'Internal: waiting on billing.', false, created + 50 * HOUR);

    const [row] = await candidatesAt(new Date(created + 72 * HOUR)).then((rows) =>
      rows.filter((r) => r.id === escalation.id),
    );
    expect(row).toBeDefined();
    expect(row.sla_requester_note_count).toBe(2);
    expect(new Date(row.sla_requester_last_note_at!).getTime()).toBe(created + 48 * HOUR);
    expect(new Date(row.sla_last_admin_update_at!).getTime()).toBe(created + 50 * HOUR);
  });
});
