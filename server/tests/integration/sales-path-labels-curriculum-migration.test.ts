/**
 * Integration test for migration 651: teach the current sales-path label
 * definitions in C2.
 *
 * Runs the shipped 401 SQL that added the old definitions, then 651, against a
 * minimal module row in a throwaway schema.
 */

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';

const migration = (name: string) =>
  readFileSync(resolve(__dirname, '../../src/db/migrations', name), 'utf8');
const RELATIONSHIPS_MIGRATION = migration('401_c2_property_relationships.sql');
const LABELS_MIGRATION = migration('651_curriculum_sales_path_labels.sql');
const ADAGENTS_SCHEMA = readFileSync(
  resolve(__dirname, '../../../static/schemas/source/adagents.json'),
  'utf8',
);

const TOPIC = 'Relationship types';
const OLD_DEFINITIONS = /in charge|a path, not the path|you manage monetization|Mediavine|PubMatic|nytimes/i;
// Phrases the lesson shares with the delegation_type description in the schema.
const SHARED_DEFINITIONS = [
  'the owner makes the sales decisions',
  "sells the inventory as the owner's",
  'sells the inventory inside its own offer, together with inventory from other owners',
];

interface KeyConcept {
  topic: string;
  explanation?: string;
  teaching_notes?: string;
}

interface LessonPlan {
  objectives: string[];
  key_concepts: KeyConcept[];
  discussion_prompts: string[];
}

describe.skipIf(!process.env.DATABASE_URL)('migration 651: sales-path labels in C2', () => {
  const schema = `sales_path_labels_migration_${randomUUID().replaceAll('-', '')}`;
  let pool: Pool;
  let client: PoolClient;

  async function readPlan(): Promise<LessonPlan> {
    const result = await client.query<{ lesson_plan: LessonPlan }>(
      "SELECT lesson_plan FROM certification_modules WHERE id = 'C2'",
    );
    return result.rows[0].lesson_plan;
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
    client = await pool.connect();
  });

  beforeEach(async () => {
    await client.query('BEGIN');
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET LOCAL search_path TO ${schema}`);
    await client.query('CREATE TABLE certification_modules (id TEXT PRIMARY KEY, lesson_plan JSONB)');
    await client.query('INSERT INTO certification_modules (id, lesson_plan) VALUES ($1, $2)', [
      'C2',
      JSON.stringify({
        objectives: ['Seeded objective'],
        key_concepts: [{ topic: 'Brand identity protocol', teaching_notes: 'Seeded notes' }],
        discussion_prompts: ['Seeded prompt'],
      }),
    ]);
    await client.query(RELATIONSHIPS_MIGRATION);
  });

  afterEach(async () => {
    await client?.query('ROLLBACK');
  });

  afterAll(async () => {
    client?.release();
    await pool?.end();
  });

  it('replaces only the label definitions and leaves the rest of the lesson alone', async () => {
    const before = await readPlan();
    const index = before.key_concepts.findIndex(concept => concept.topic === TOPIC);
    expect(before.key_concepts[index].explanation).toMatch(OLD_DEFINITIONS);

    await client.query(LABELS_MIGRATION);

    const after = await readPlan();
    const concept = after.key_concepts[index];
    expect(concept.topic).toBe(TOPIC);
    expect(concept).not.toHaveProperty('explanation');
    expect(concept.teaching_notes).not.toMatch(OLD_DEFINITIONS);

    const expected = structuredClone(before);
    expected.key_concepts[index] = concept;
    expect(after).toEqual(expected);
  });

  it('teaches the definitions the adagents.json schema publishes', async () => {
    await client.query(LABELS_MIGRATION);

    const notes = (await readPlan()).key_concepts.find(concept => concept.topic === TOPIC)?.teaching_notes;
    for (const phrase of SHARED_DEFINITIONS) {
      // The schema states each definition as its own value description, which starts a sentence.
      expect(ADAGENTS_SCHEMA.toLowerCase(), 'schema').toContain(phrase);
      expect(notes, 'lesson').toContain(phrase);
    }
  });

  it('gives the same result when it runs twice', async () => {
    await client.query(LABELS_MIGRATION);
    const once = await readPlan();
    await client.query(LABELS_MIGRATION);
    expect(await readPlan()).toEqual(once);
  });

  it.each([
    {
      scenario: 'the concept is missing',
      breakFixture: `UPDATE certification_modules SET lesson_plan = jsonb_set(lesson_plan, '{key_concepts}', '[]')`,
      error: 'C2 key concept "Relationship types" not found',
    },
    {
      scenario: 'C2 is missing',
      breakFixture: 'DELETE FROM certification_modules',
      error: 'Module C2 not found or has no key_concepts array',
    },
    {
      scenario: 'C2 has no key concepts',
      breakFixture: `UPDATE certification_modules SET lesson_plan = lesson_plan - 'key_concepts'`,
      error: 'Module C2 not found or has no key_concepts array',
    },
  ])('fails instead of silently skipping when $scenario', async ({ breakFixture, error }) => {
    await client.query(breakFixture);

    await client.query('SAVEPOINT before_migration');
    await expect(client.query(LABELS_MIGRATION)).rejects.toThrow(error);
    await client.query('ROLLBACK TO SAVEPOINT before_migration');
  });
});
