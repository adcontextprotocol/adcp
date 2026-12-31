/**
 * Integration test for migration 652: teach all three sales-path labels in S7,
 * and correct the delegated example in the adagents.json vs ads.txt article.
 *
 * Runs the shipped 519 and 338 SQL that added the old text, then 652, in a
 * throwaway schema.
 */

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';

const migration = (name: string) =>
  readFileSync(resolve(__dirname, '../../src/db/migrations', name), 'utf8');
const S7_MIGRATION = migration('519_brand_specialist_curriculum.sql');
const ARTICLE_MIGRATION = migration('338_adagents_vs_ads_txt_perspective.sql');
const LABELS_MIGRATION = migration('652_sales_path_labels_s7_and_article.sql');
const ADAGENTS_SCHEMA = readFileSync(
  resolve(__dirname, '../../../static/schemas/source/adagents.json'),
  'utf8',
);

const TOPIC = 'Bilateral adagents.json confirmation';
const SLUG = 'adagents-json-vs-ads-txt';

interface LessonPlan {
  key_concepts: { topic: string; teaching_notes: string }[];
}

describe.skipIf(!process.env.DATABASE_URL)('migration 652: sales-path labels in S7 and the article', () => {
  const schema = `sales_path_labels_s7_${randomUUID().replaceAll('-', '')}`;
  let pool: Pool;
  let client: PoolClient;

  async function readPlan(): Promise<LessonPlan> {
    const result = await client.query<{ lesson_plan: LessonPlan }>(
      "SELECT lesson_plan FROM certification_modules WHERE id = 'S7'",
    );
    return result.rows[0].lesson_plan;
  }

  async function readArticle(): Promise<string> {
    const result = await client.query<{ content: string }>(
      'SELECT content FROM perspectives WHERE slug = $1',
      [SLUG],
    );
    return result.rows[0].content;
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
    client = await pool.connect();
  });

  beforeEach(async () => {
    await client.query('BEGIN');
    await client.query(`CREATE SCHEMA ${schema}`);
    // Copy the real table shapes, without their data or foreign keys.
    for (const table of ['badges', 'certification_modules', 'certification_credentials', 'perspectives']) {
      await client.query(`CREATE TABLE ${schema}.${table} (LIKE public.${table} INCLUDING DEFAULTS INCLUDING INDEXES)`);
    }
    await client.query(`SET LOCAL search_path TO ${schema}, public`);
    await client.query(S7_MIGRATION);
    await client.query(ARTICLE_MIGRATION);
  });

  afterEach(async () => {
    await client?.query('ROLLBACK');
  });

  afterAll(async () => {
    client?.release();
    await pool?.end();
  });

  it('names all three labels in S7 and leaves the rest of the lesson alone', async () => {
    const before = await readPlan();
    const index = before.key_concepts.findIndex(concept => concept.topic === TOPIC);
    expect(before.key_concepts[index].teaching_notes).toContain('(direct vs delegated)');

    await client.query(LABELS_MIGRATION);

    const after = await readPlan();
    const notes = after.key_concepts[index].teaching_notes;
    expect(notes).not.toContain('(direct vs delegated)');
    expect(notes).toMatch(/direct \(.*delegated \(.*ad_network \(/);
    for (const phrase of [
      "sells the inventory as the owner's",
      'sells the inventory inside its own offer, together with inventory from other owners',
    ]) {
      expect(ADAGENTS_SCHEMA, 'schema').toContain(phrase);
      expect(notes, 'lesson').toContain(phrase);
    }

    const expected = structuredClone(before);
    expected.key_concepts[index].teaching_notes = notes;
    expect(after).toEqual(expected);
  });

  it('gives the delegated path in the article to a sales house and changes four lines', async () => {
    const before = (await readArticle()).split('\n');

    await client.query(LABELS_MIGRATION);

    const article = await readArticle();
    const after = article.split('\n');
    expect(after).toHaveLength(before.length);
    expect(after.filter((line, index) => line !== before[index])).toHaveLength(4);

    const example = JSON.parse(article.match(/```json\n([\s\S]*?)```/)![1]);
    expect(
      example.authorized_agents.map((agent: { url: string; delegation_type: string }) => [
        agent.url,
        agent.delegation_type,
      ]),
    ).toEqual([
      ['https://sales.pinnacle.example', 'direct'],
      ['https://sales.northwind.example', 'delegated'],
      ['https://riverline.example', 'ad_network'],
    ]);
  });

  it('gives the same result when it runs twice', async () => {
    await client.query(LABELS_MIGRATION);
    const once = [await readPlan(), await readArticle()];
    await client.query(LABELS_MIGRATION);
    expect([await readPlan(), await readArticle()]).toEqual(once);
  });

  it('leaves an edited article alone and still updates S7', async () => {
    await client.query(
      `UPDATE perspectives SET content = replace(content, 'Programmatic supply', 'Edited on the site') WHERE slug = $1`,
      [SLUG],
    );
    const edited = await readArticle();

    await client.query(LABELS_MIGRATION);

    expect(await readArticle()).toBe(edited);
    expect(JSON.stringify(await readPlan())).toContain('ad_network (another company');
  });

  it('does not fail when the article is missing', async () => {
    await client.query('DELETE FROM perspectives');
    await expect(client.query(LABELS_MIGRATION)).resolves.toBeDefined();
  });

  it.each([
    {
      scenario: 'the passage is missing',
      breakFixture: `UPDATE certification_modules SET lesson_plan = '{}' WHERE id = 'S7'`,
      error: 'S7 passage on delegation_type not found',
    },
    {
      scenario: 'S7 is missing',
      breakFixture: `DELETE FROM certification_modules WHERE id = 'S7'`,
      error: 'Module S7 not found or has no lesson plan',
    },
  ])('fails instead of silently skipping when $scenario', async ({ breakFixture, error }) => {
    await client.query(breakFixture);

    await client.query('SAVEPOINT before_migration');
    await expect(client.query(LABELS_MIGRATION)).rejects.toThrow(error);
    await client.query('ROLLBACK TO SAVEPOINT before_migration');
  });
});
