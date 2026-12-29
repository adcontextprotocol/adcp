/**
 * The training agent keeps its own copy of the SDK's reporting SQL, in numbered
 * migrations. An SDK upgrade that adds a column needs a new migration, or the
 * SDK's startup probe fails and the server exits at boot. The PostgreSQL suite
 * that opens the real runtime needs a database, so CI skips it; this check
 * needs none.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { getReportingWebhookActivityMigration } from '@adcp/sdk';
import {
  getNotificationSubscriptionMigration,
  getWebhookDeliveryMigration,
  getWebhookDeliveryRecoveryMigration,
} from '@adcp/sdk/server';
import {
  REPORTING_LEDGER_MIGRATION,
  REPORTING_OBJECT_WRITE_AUTHORITY_MIGRATION,
  REPORTING_REVISION_SLICE_HISTORY_MIGRATION,
} from '@adcp/reporting-storage';
import { REPORTING_MANAGED_DELIVERY_MIGRATION } from '@adcp/reporting-storage/managed';
import { getReportingNotificationActivityMigration } from '@adcp/reporting-storage/notifications';
import { TRAINING_REPORTING_SCHEMA } from '../../src/training-agent/gcs-reporting-config.js';

const NAME = '"?([a-z_][a-z0-9_]*)"?';
const NOT_A_COLUMN = new Set(['primary', 'unique', 'check', 'constraint', 'foreign', 'exclude', 'like']);

/** Every `table.column` that a script creates. */
function columns(sql: string): Set<string> {
  const found = new Set<string>();
  const text = sql.replace(/--.*$/gm, '');
  for (const table of text.matchAll(new RegExp(`CREATE TABLE (?:IF NOT EXISTS )?${NAME}\\s*\\(`, 'gi'))) {
    // Split the body at its top-level commas: a CHECK or a REFERENCES list has commas of its own.
    let depth = 1;
    let item = '';
    const items: string[] = [];
    for (let i = table.index + table[0].length; i < text.length && depth > 0; i++) {
      const char = text[i];
      if (char === '(') depth++;
      if (char === ')') depth--;
      if (depth === 0 || (depth === 1 && char === ',')) { items.push(item); item = ''; } else item += char;
    }
    for (const definition of items) {
      const column = new RegExp(`^\\s*${NAME}\\s`, 'i').exec(definition)?.[1];
      if (column && !NOT_A_COLUMN.has(column.toLowerCase())) found.add(`${table[1]}.${column}`);
    }
  }
  for (const statement of text.split(';')) {
    const table = new RegExp(`ALTER TABLE (?:IF EXISTS )?(?:ONLY )?${NAME}`, 'i').exec(statement)?.[1];
    if (!table) continue;
    for (const added of statement.matchAll(new RegExp(`ADD COLUMN (?:IF NOT EXISTS )?${NAME}`, 'gi'))) {
      found.add(`${table}.${added[1]}`);
    }
  }
  return found;
}

describe('training GCS reporting migrations', () => {
  const directory = new URL('../../src/db/migrations/', import.meta.url);
  const ours = columns(readdirSync(directory)
    .filter(file => file.endsWith('.sql'))
    .map(file => readFileSync(new URL(file, directory), 'utf8'))
    .filter(sql => sql.includes(`search_path = ${TRAINING_REPORTING_SCHEMA}`))
    .join('\n'));

  it.each([
    ['ledger', REPORTING_LEDGER_MIGRATION],
    ['revision history', REPORTING_REVISION_SLICE_HISTORY_MIGRATION],
    ['managed delivery', REPORTING_MANAGED_DELIVERY_MIGRATION],
    ['object writes', REPORTING_OBJECT_WRITE_AUTHORITY_MIGRATION],
    ['notification subscriptions', getNotificationSubscriptionMigration()],
    ['webhook deliveries', getWebhookDeliveryMigration()],
    ['webhook retries', getWebhookDeliveryRecoveryMigration()],
    ['notification activity', getReportingNotificationActivityMigration()],
    ['webhook activity', getReportingWebhookActivityMigration()],
  ])('create every column the installed SDK uses for %s', (_name, sql) => {
    const theirs = columns(sql);
    expect(theirs.size).toBeGreaterThan(0);
    expect([...theirs].filter(column => !ours.has(column))).toEqual([]);
  });
});
