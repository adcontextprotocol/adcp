import { query, getPool } from './client.js';
import type { PoolClient } from 'pg';
import { computeJourneyStage } from '../addie/services/journey-computation.js';
import { CommunityDatabase } from './community-db.js';
import { createLogger } from '../logger.js';
import {
  withActiveCredentialEventMutation,
  withActiveCredentialSetMutation,
} from './identity-db.js';
import type {
  WorkingGroup,
  WorkingGroupLeader,
  WorkingGroupMembership,
  PublicWorkingGroupMember,
  CreateWorkingGroupInput,
  UpdateWorkingGroupInput,
  WorkingGroupWithMemberCount,
  WorkingGroupWithDetails,
  AddWorkingGroupMemberInput,
  CommitteeType,
  EventInterestLevel,
  EventInterestSource,
  CommitteeDocument,
  CreateCommitteeDocumentInput,
  UpdateCommitteeDocumentInput,
  CommitteeSummary,
  CommitteeSummaryType,
  CommitteeDocumentActivity,
  DocumentActivityType,
  DocumentIndexStatus,
} from '../types.js';

const logger = createLogger('working-group-db');

const AAO_ADMIN_WORKING_GROUP_SLUG = 'aao-admin';

export type AAOAdminMembershipAuditMechanism =
  | 'aao_admin_working_group'
  | 'break_glass_admin_email'
  | 'static_admin_api_key'
  | 'development';

interface AAOAdminMembershipMutationInput {
  targetUserId: string;
  actorUserId: string;
  actorAuthorizationMechanism: AAOAdminMembershipAuditMechanism;
  reason: string;
}

/**
 * Escape LIKE pattern wildcards to prevent SQL injection
 */
function escapeLikePattern(str: string): string {
  return str.replace(/[%_\\]/g, '\\$&');
}

/**
 * Extract Slack channel ID from a Slack URL
 * Handles formats like:
 * - https://agenticads.slack.com/archives/C09HEERCY8P
 * - https://app.slack.com/client/T123/C09HEERCY8P
 * Returns null if no valid channel ID found
 */
function extractSlackChannelId(url: string | null | undefined): string | null {
  if (!url) return null;

  // Slack channel IDs start with C (public) or G (private) followed by alphanumeric
  const channelIdPattern = /[CG][A-Z0-9]{8,}/;

  // Try to extract from URL path
  try {
    const urlObj = new URL(url);
    const pathParts = urlObj.pathname.split('/').filter(Boolean);

    // Look for channel ID in path segments (usually the last one)
    for (let i = pathParts.length - 1; i >= 0; i--) {
      const match = pathParts[i].match(channelIdPattern);
      if (match) {
        return match[0];
      }
    }
  } catch {
    // If URL parsing fails, try regex on the whole string
    const match = url.match(channelIdPattern);
    if (match) {
      return match[0];
    }
  }

  return null;
}

/**
 * Database operations for working groups
 */
export class WorkingGroupDatabase {
  /**
   * Generic working-group mutations must never change the platform-admin
   * group. The audited grant/revoke methods below are the intentionally
   * narrow bypass: they resolve the server-owned slug in their transaction
   * and do not call this generic mutation surface.
   */
  private async assertGenericMutationAllowed(
    workingGroupId: string,
    externalClient?: PoolClient,
  ): Promise<void> {
    const result = externalClient
      ? await externalClient.query<{ slug: string }>(
          'SELECT slug FROM working_groups WHERE id = $1',
          [workingGroupId],
        )
      : await query<{ slug: string }>(
          'SELECT slug FROM working_groups WHERE id = $1',
          [workingGroupId],
        );
    if (result.rows[0]?.slug === AAO_ADMIN_WORKING_GROUP_SLUG) {
      throw new Error('AAO site-admin group can only be changed through the dedicated audited workflow');
    }
  }

  private assertGenericSlugAllowed(slug: string | undefined): void {
    if (slug === AAO_ADMIN_WORKING_GROUP_SLUG) {
      throw new Error('The aao-admin slug is reserved for the dedicated audited site-admin workflow');
    }
  }

  /**
   * Resolve a user ID to its canonical WorkOS user ID.
   * If the ID is a Slack user ID with a linked WorkOS account, returns the WorkOS ID.
   * Otherwise returns the original ID unchanged.
   */
  async resolveToCanonicalUserId(userId: string): Promise<string> {
    // Check if this is a Slack user ID with a linked WorkOS account
    const result = await query<{ workos_user_id: string }>(
      `SELECT workos_user_id FROM slack_user_mappings
       WHERE slack_user_id = $1 AND workos_user_id IS NOT NULL`,
      [userId]
    );
    return result.rows[0]?.workos_user_id ?? userId;
  }

  // ============== Working Groups ==============

  /**
   * Create a new working group
   */
  async createWorkingGroup(input: CreateWorkingGroupInput): Promise<WorkingGroup> {
    this.assertGenericSlugAllowed(input.slug);
    // Auto-extract channel ID from URL if not explicitly provided
    const channelId = input.slack_channel_id || extractSlackChannelId(input.slack_channel_url);

    if (input.parent_id) {
      await this.assertValidParent(null, input.parent_id);
    }

    const result = await query<WorkingGroup>(
      `INSERT INTO working_groups (
        name, slug, description, slack_channel_url, slack_channel_id,
        is_private, status, display_order, committee_type, region,
        linked_event_id, event_start_date, event_end_date, event_location, auto_archive_after_event,
        logo_url, website_url, topics, parent_id
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
      RETURNING *`,
      [
        input.name,
        input.slug,
        input.description || null,
        input.slack_channel_url || null,
        channelId,
        input.is_private ?? false,
        input.status ?? 'active',
        input.display_order ?? 0,
        input.committee_type ?? 'working_group',
        input.region || null,
        input.linked_event_id || null,
        input.event_start_date || null,
        input.event_end_date || null,
        input.event_location || null,
        input.auto_archive_after_event ?? true,
        input.logo_url || null,
        input.website_url || null,
        input.topics ? JSON.stringify(input.topics) : '[]',
        input.parent_id || null,
      ]
    );

    const workingGroup = result.rows[0];

    // Add leaders if provided
    if (input.leader_user_ids && input.leader_user_ids.length > 0) {
      await this.setLeaders(workingGroup.id, input.leader_user_ids);
      workingGroup.leaders = await this.getLeaders(workingGroup.id);
    }

    return workingGroup;
  }

  /**
   * Get working group by ID
   */
  async getWorkingGroupById(id: string): Promise<WorkingGroup | null> {
    const result = await query<WorkingGroup>(
      'SELECT * FROM working_groups WHERE id = $1',
      [id]
    );
    if (!result.rows[0]) return null;

    const workingGroup = result.rows[0];
    workingGroup.leaders = await this.getLeaders(id);
    return workingGroup;
  }

  /**
   * Get working group by slug
   */
  async getWorkingGroupBySlug(slug: string): Promise<WorkingGroup | null> {
    const result = await query<WorkingGroup>(
      'SELECT * FROM working_groups WHERE slug = $1',
      [slug]
    );
    if (!result.rows[0]) return null;

    const workingGroup = result.rows[0];
    workingGroup.leaders = await this.getLeaders(workingGroup.id);
    return workingGroup;
  }

  /**
   * Get only a working-group ID by slug.
   *
   * Authorization checks use this narrow lookup so they do not fetch leaders
   * or other presentation data on every uncached decision.
   */
  async getWorkingGroupIdBySlug(slug: string): Promise<string | null> {
    const result = await query<{ id: string }>(
      'SELECT id FROM working_groups WHERE slug = $1',
      [slug],
    );
    return result.rows[0]?.id ?? null;
  }

  /**
   * Update working group
   */
  async updateWorkingGroup(
    id: string,
    updates: UpdateWorkingGroupInput
  ): Promise<WorkingGroup | null> {
    this.assertGenericSlugAllowed(updates.slug);
    await this.assertGenericMutationAllowed(id);

    // Auto-extract channel ID from URL if URL is being updated and channel_id isn't explicitly set
    if (updates.slack_channel_url !== undefined && updates.slack_channel_id === undefined) {
      updates.slack_channel_id = extractSlackChannelId(updates.slack_channel_url) ?? undefined;
    }

    const COLUMN_MAP: Record<string, string> = {
      name: 'name',
      slug: 'slug',
      description: 'description',
      slack_channel_url: 'slack_channel_url',
      slack_channel_id: 'slack_channel_id',
      is_private: 'is_private',
      status: 'status',
      display_order: 'display_order',
      committee_type: 'committee_type',
      region: 'region',
      linked_event_id: 'linked_event_id',
      event_start_date: 'event_start_date',
      event_end_date: 'event_end_date',
      event_location: 'event_location',
      auto_archive_after_event: 'auto_archive_after_event',
      logo_url: 'logo_url',
      website_url: 'website_url',
      parent_id: 'parent_id',
    };

    if (updates.parent_id !== undefined) {
      await this.assertValidParent(id, updates.parent_id);
    }

    // Block committee_type change to a non-parent type if this group has subgroups.
    if (updates.committee_type && !['working_group', 'governance'].includes(updates.committee_type)) {
      const children = await query<{ count: string }>(
        'SELECT COUNT(*)::text as count FROM working_groups WHERE parent_id = $1',
        [id]
      );
      if (parseInt(children.rows[0]?.count || '0', 10) > 0) {
        throw new Error(`Cannot change committee type to '${updates.committee_type}' while subgroups exist. Reparent or archive subgroups first.`);
      }
    }

    // Update leaders first: a refused leader change (a newly added leader
    // without an active credential) then rejects the save before any other
    // field is written, instead of persisting half of it.
    if (updates.leader_user_ids !== undefined) {
      await this.setLeaders(id, updates.leader_user_ids);
    }

    const setClauses: string[] = [];
    const params: unknown[] = [];
    let paramIndex = 1;

    for (const [key, value] of Object.entries(updates)) {
      // Handle leaders separately
      if (key === 'leader_user_ids') continue;
      // Handle topics separately (JSONB)
      if (key === 'topics') continue;

      const columnName = COLUMN_MAP[key];
      if (!columnName) {
        continue;
      }
      setClauses.push(`${columnName} = $${paramIndex++}`);
      params.push(value);
    }

    // Handle topics (JSONB column)
    if (updates.topics !== undefined) {
      setClauses.push(`topics = $${paramIndex++}`);
      params.push(JSON.stringify(updates.topics));
    }

    // Update working group fields if any
    if (setClauses.length > 0) {
      params.push(id);
      const sql = `
        UPDATE working_groups
        SET ${setClauses.join(', ')}, updated_at = NOW()
        WHERE id = $${paramIndex}
        RETURNING *
      `;
      await query<WorkingGroup>(sql, params);
    }

    return this.getWorkingGroupById(id);
  }

  /**
   * Deactivate a working group by setting status to 'inactive'
   */
  async deactivateWorkingGroup(id: string): Promise<boolean> {
    await this.assertGenericMutationAllowed(id);
    const result = await query(
      `UPDATE working_groups SET status = 'inactive', updated_at = NOW() WHERE id = $1`,
      [id]
    );
    return (result.rowCount || 0) > 0;
  }

  /**
   * Reactivate a working group by setting status to 'active'
   */
  async reactivateWorkingGroup(id: string): Promise<boolean> {
    await this.assertGenericMutationAllowed(id);
    const result = await query(
      `UPDATE working_groups SET status = 'active', updated_at = NOW() WHERE id = $1`,
      [id]
    );
    return (result.rowCount || 0) > 0;
  }

  /**
   * List all working groups with member count
   */
  async listWorkingGroups(options: {
    status?: string;
    includePrivate?: boolean;
    search?: string;
    committee_type?: CommitteeType | CommitteeType[];
    excludeGovernance?: boolean;
  } = {}): Promise<WorkingGroupWithMemberCount[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];
    let paramIndex = 1;

    if (options.status) {
      conditions.push(`wg.status = $${paramIndex++}`);
      params.push(options.status);
    }

    if (!options.includePrivate) {
      conditions.push(`wg.is_private = false`);
    }

    if (options.search) {
      conditions.push(`(wg.name ILIKE $${paramIndex} OR wg.description ILIKE $${paramIndex})`);
      params.push(`%${escapeLikePattern(options.search)}%`);
      paramIndex++;
    }

    // Filter by committee type
    if (options.committee_type) {
      const types = Array.isArray(options.committee_type)
        ? options.committee_type
        : [options.committee_type];
      conditions.push(`wg.committee_type = ANY($${paramIndex})`);
      params.push(types);
    }

    // Exclude governance committees from public listings
    if (options.excludeGovernance) {
      conditions.push(`wg.committee_type != 'governance'`);
    }

    const whereClause = conditions.length > 0
      ? `WHERE ${conditions.join(' AND ')}`
      : '';

    const result = await query<WorkingGroupWithMemberCount>(
      `SELECT wg.*, COUNT(wgm.id)::int AS member_count
       FROM working_groups wg
       LEFT JOIN working_group_memberships wgm ON wg.id = wgm.working_group_id AND wgm.status = 'active'
       ${whereClause}
       GROUP BY wg.id
       ORDER BY wg.display_order, wg.name`,
      params
    );

    // Batch fetch leaders for all groups
    const groups = result.rows;
    const groupIds = groups.map(g => g.id);
    const leadersByGroup = await this.getLeadersBatch(groupIds);

    for (const group of groups) {
      group.leaders = leadersByGroup.get(group.id) || [];
    }

    return groups;
  }

  /**
   * List working groups visible to a specific user (public + private they're a member of)
   */
  async listWorkingGroupsForUser(userId: string, options: {
    committee_type?: CommitteeType | CommitteeType[];
    excludeGovernance?: boolean;
  } = {}): Promise<WorkingGroupWithMemberCount[]> {
    const conditions: string[] = [
      `wg.status = 'active'`,
      `(wg.is_private = false OR EXISTS (
        SELECT 1 FROM working_group_memberships wgm
        WHERE wgm.working_group_id = wg.id
          AND wgm.workos_user_id = $1
          AND wgm.status = 'active'
      ))`,
    ];
    const params: unknown[] = [userId];
    let paramIndex = 2;

    // Filter by committee type
    if (options.committee_type) {
      const types = Array.isArray(options.committee_type)
        ? options.committee_type
        : [options.committee_type];
      conditions.push(`wg.committee_type = ANY($${paramIndex})`);
      params.push(types);
    }

    // Exclude governance committees from public listings
    if (options.excludeGovernance) {
      conditions.push(`wg.committee_type != 'governance'`);
    }

    const whereClause = `WHERE ${conditions.join(' AND ')}`;

    const result = await query<WorkingGroupWithMemberCount>(
      `SELECT wg.*, COUNT(wgm2.id)::int AS member_count
       FROM working_groups wg
       LEFT JOIN working_group_memberships wgm2 ON wg.id = wgm2.working_group_id AND wgm2.status = 'active'
       ${whereClause}
       GROUP BY wg.id
       ORDER BY wg.display_order, wg.name`,
      params
    );

    // Batch fetch leaders for all groups
    const groups = result.rows;
    const groupIds = groups.map(g => g.id);
    const leadersByGroup = await this.getLeadersBatch(groupIds);

    for (const group of groups) {
      group.leaders = leadersByGroup.get(group.id) || [];
    }

    return groups;
  }

  /**
   * Get working group with full details including memberships
   */
  async getWorkingGroupWithDetails(id: string): Promise<WorkingGroupWithDetails | null> {
    const wg = await this.getWorkingGroupById(id);
    if (!wg) return null;

    const memberships = await this.getMembershipsByWorkingGroup(id);
    const memberCount = memberships.filter(m => m.status === 'active').length;

    return {
      ...wg,
      member_count: memberCount,
      memberships,
    };
  }

  /**
   * Check if slug is available
   */
  async isSlugAvailable(slug: string, excludeId?: string): Promise<boolean> {
    let sql = 'SELECT 1 FROM working_groups WHERE slug = $1';
    const params: unknown[] = [slug];

    if (excludeId) {
      sql += ' AND id != $2';
      params.push(excludeId);
    }

    sql += ' LIMIT 1';

    const result = await query(sql, params);
    return result.rows.length === 0;
  }

  /**
   * Get working group by Slack channel ID
   */
  async getWorkingGroupBySlackChannelId(slackChannelId: string): Promise<WorkingGroup | null> {
    const result = await query<WorkingGroup>(
      `SELECT * FROM working_groups
       WHERE slack_channel_id = $1 AND status = 'active'`,
      [slackChannelId]
    );
    return result.rows[0] || null;
  }

  /**
   * List working groups that have Slack channel IDs configured
   */
  async listWorkingGroupsWithSlackChannel(): Promise<WorkingGroup[]> {
    const result = await query<WorkingGroup>(
      `SELECT * FROM working_groups
       WHERE slack_channel_id IS NOT NULL AND status = 'active'
       ORDER BY display_order, name`
    );
    return result.rows;
  }

  /**
   * List direct subgroups of a working group.
   */
  async listSubgroups(parentId: string): Promise<WorkingGroup[]> {
    const result = await query<WorkingGroup>(
      `SELECT * FROM working_groups
       WHERE parent_id = $1
       ORDER BY display_order, name`,
      [parentId]
    );
    return result.rows;
  }

  /**
   * Get a group's ID plus all of its descendant IDs. Hierarchy is capped at
   * two levels, so we only look one level deep.
   */
  async getDescendantIds(groupId: string): Promise<string[]> {
    const result = await query<{ id: string }>(
      `SELECT id FROM working_groups WHERE id = $1 OR parent_id = $1`,
      [groupId]
    );
    return result.rows.map(r => r.id);
  }

  /**
   * Like `getDescendantIds` but excludes private subgroups the caller is not
   * a member of. Use this when building aggregated feeds so private subgroup
   * posts/events don't leak to non-members viewing the public parent.
   *
   * The ordinary target group itself is always included — visibility of the target is
   * the caller's responsibility (the route guards against viewing private
   * groups you aren't in).
   *
   * Pass `isAdmin: true` to skip ordinary subgroup privacy filters (for admin views).
   * The reserved platform group always requires the caller's exact authenticated
   * platform decision, including when historical data places it under a parent.
   */
  async getVisibleDescendantIds(
    groupId: string,
    userId: string | null,
    options: { isAdmin?: boolean; canViewReservedAdminGroup?: boolean } = {},
  ): Promise<string[]> {
    const result = await query<{ id: string; slug: string; is_private: boolean; parent_id: string | null }>(
      `SELECT id, slug, is_private, parent_id FROM working_groups
       WHERE id = $1 OR parent_id = $1`,
      [groupId]
    );

    const allowed: string[] = [];
    for (const row of result.rows) {
      // Canonical membership and an incorrect privacy flag cannot expose
      // reserved administrator content through an ordinary parent's feed.
      if (row.slug === AAO_ADMIN_WORKING_GROUP_SLUG) {
        if (options.canViewReservedAdminGroup === true) allowed.push(row.id);
        continue;
      }
      // Target group: always include.
      if (row.id === groupId) {
        allowed.push(row.id);
        continue;
      }
      // Admins see everything.
      if (options.isAdmin) {
        allowed.push(row.id);
        continue;
      }
      // Public subgroup: include.
      if (!row.is_private) {
        allowed.push(row.id);
        continue;
      }
      // Private subgroup: only if caller is a direct member.
      if (userId && await this.isMember(row.id, userId)) {
        allowed.push(row.id);
      }
    }
    return allowed;
  }

  /**
   * True if the user is an active member of the group or any of its descendants.
   */
  async isFamilyMember(groupId: string, userId: string): Promise<boolean> {
    const result = await query<{ exists: boolean }>(
      `SELECT EXISTS(
         SELECT 1 FROM working_group_memberships m
         JOIN working_groups g ON g.id = m.working_group_id
         WHERE (g.id = $1 OR g.parent_id = $1)
           AND m.workos_user_id = $2
           AND m.status = 'active'
       ) as exists`,
      [groupId, userId]
    );
    return !!result.rows[0]?.exists;
  }

  /**
   * Count of distinct active members across the group and all descendants.
   */
  async countFamilyMembers(groupId: string): Promise<number> {
    const result = await query<{ count: string }>(
      `SELECT COUNT(DISTINCT m.workos_user_id)::text as count
         FROM working_group_memberships m
         JOIN working_groups g ON g.id = m.working_group_id
         WHERE (g.id = $1 OR g.parent_id = $1)
           AND m.status = 'active'`,
      [groupId]
    );
    return parseInt(result.rows[0]?.count || '0', 10);
  }

  /**
   * Resolve the Slack channel to post to for a given group. Walks up the
   * parent chain until a channel is found. Returns the resolving group so
   * callers can label cross-group posts with the originating subgroup.
   */
  async resolveNotificationChannel(groupId: string): Promise<{
    channelId: string | null;
    viaParent: boolean;
    group: WorkingGroup | null;
  }> {
    const origin = await this.getWorkingGroupById(groupId);
    if (!origin) return { channelId: null, viaParent: false, group: null };

    if (origin.slack_channel_id) {
      return { channelId: origin.slack_channel_id, viaParent: false, group: origin };
    }

    // Walk up. Cap at two levels; after that we give up.
    let cursor: string | null = origin.parent_id ?? null;
    while (cursor) {
      const parent = await this.getWorkingGroupById(cursor);
      if (!parent) break;
      if (parent.slack_channel_id) {
        return { channelId: parent.slack_channel_id, viaParent: true, group: origin };
      }
      cursor = parent.parent_id ?? null;
    }

    return { channelId: null, viaParent: false, group: origin };
  }

  /**
   * Graduate a topic on a parent WG to a full subgroup.
   *
   * Runs in a single transaction:
   *   1. Creates a new WG with `parent_id = parent.id`, inheriting the topic's
   *      name/description/slack_channel_id.
   *   2. Converts topic subscribers (users with `topic.slug` in their
   *      `topic_slugs`) into active members of the new subgroup.
   *   3. Removes the topic slug from every affected subscription row.
   *   4. Reassigns meeting_series, meetings, and perspectives tagged with the
   *      topic to the new subgroup.
   *   5. Removes the topic from the parent's topics JSONB.
   *
   * Returns the new subgroup plus counts of what moved.
   */
  async graduateTopicToSubgroup(
    parentSlug: string,
    topicSlug: string
  ): Promise<{
    subgroup: WorkingGroup;
    moved: {
      subscriptions: number;
      meeting_series: number;
      meetings: number;
      perspectives: number;
    };
  }> {
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // 1. Load parent + find the topic
      const parentResult = await client.query<WorkingGroup>(
        'SELECT * FROM working_groups WHERE slug = $1 FOR UPDATE',
        [parentSlug]
      );
      const parent = parentResult.rows[0];
      if (!parent) throw new Error(`Parent working group not found: ${parentSlug}`);

      const topics = (parent.topics || []) as Array<{ slug: string; name: string; description?: string; slack_channel_id?: string }>;
      const topic = topics.find(t => t.slug === topicSlug);
      if (!topic) throw new Error(`Topic '${topicSlug}' not found on '${parentSlug}'`);

      // Ensure parent is a valid parent type (working_group or governance)
      if (!['working_group', 'governance'].includes(parent.committee_type)) {
        throw new Error(`Cannot graduate topics from '${parent.committee_type}' committees`);
      }
      // Ensure parent isn't already a subgroup (depth cap)
      if (parent.parent_id) {
        throw new Error('Cannot graduate a topic on a subgroup (hierarchy is two levels)');
      }

      // 2. Pick a slug for the new subgroup. If bare slug collides, prefix with parent slug.
      let newSlug = topic.slug;
      const collision = await client.query<{ id: string }>(
        'SELECT id FROM working_groups WHERE slug = $1',
        [newSlug]
      );
      if (collision.rows[0]) {
        newSlug = `${parent.slug}-${topic.slug}`;
      }

      // 3. Insert the new subgroup
      const subgroupResult = await client.query<WorkingGroup>(
        `INSERT INTO working_groups (
          name, slug, description, committee_type, status, is_private,
          display_order, slack_channel_id, parent_id, topics
        ) VALUES ($1, $2, $3, $4, 'active', $5, 0, $6, $7, '[]'::jsonb)
        RETURNING *`,
        [
          topic.name,
          newSlug,
          topic.description || null,
          parent.committee_type,
          parent.is_private,
          topic.slack_channel_id || null,
          parent.id,
        ]
      );
      const subgroup = subgroupResult.rows[0];

      // 4. Do not turn subscriptions into authority automatically. Without a
      // durable graduation intent journal, a subscriber can be deleted while
      // this long content transaction is in flight and then be recreated as
      // an active subgroup member. Operators may add active subscribers via
      // the lifecycle-fenced membership workflow after graduation.
      const addedMembers = 0;

      // 5. Strip the topic slug from parent subscription rows; delete empty ones
      await client.query(
        `UPDATE working_group_topic_subscriptions
         SET topic_slugs = array_remove(topic_slugs, $2), updated_at = NOW()
         WHERE working_group_id = $1 AND $2 = ANY(topic_slugs)`,
        [parent.id, topicSlug]
      );
      await client.query(
        `DELETE FROM working_group_topic_subscriptions
         WHERE working_group_id = $1 AND (topic_slugs IS NULL OR cardinality(topic_slugs) = 0)`,
        [parent.id]
      );

      // 6. Reassign content. meeting_series, meetings, and perspectives all
      // carry a topic_slugs array. Move rows that include this topic to the
      // subgroup and strip the topic slug.
      const movedSeries = await client.query<{ id: string }>(
        `UPDATE meeting_series
         SET working_group_id = $1,
             topic_slugs = array_remove(topic_slugs, $3),
             updated_at = NOW()
         WHERE working_group_id = $2 AND $3 = ANY(topic_slugs)
         RETURNING id`,
        [subgroup.id, parent.id, topicSlug]
      );
      const movedMeetings = await client.query<{ id: string }>(
        `UPDATE meetings
         SET working_group_id = $1,
             topic_slugs = array_remove(topic_slugs, $3),
             updated_at = NOW()
         WHERE working_group_id = $2 AND $3 = ANY(topic_slugs)
         RETURNING id`,
        [subgroup.id, parent.id, topicSlug]
      );
      const movedPerspectives = await client.query<{ id: string }>(
        `UPDATE perspectives
         SET working_group_id = $1,
             tags = array_remove(tags, $3),
             updated_at = NOW()
         WHERE working_group_id = $2 AND $3 = ANY(tags)
         RETURNING id`,
        [subgroup.id, parent.id, topicSlug]
      );

      // 7. Remove the topic from the parent's topics JSONB
      const newTopics = topics.filter(t => t.slug !== topicSlug);
      await client.query(
        'UPDATE working_groups SET topics = $1, updated_at = NOW() WHERE id = $2',
        [JSON.stringify(newTopics), parent.id]
      );

      await client.query('COMMIT');
      return {
        subgroup,
        moved: {
          subscriptions: addedMembers,
          meeting_series: movedSeries.rowCount || 0,
          meetings: movedMeetings.rowCount || 0,
          perspectives: movedPerspectives.rowCount || 0,
        },
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Validate that assigning a parent to a working group would not create a cycle
   * or a self-reference. Throws on invalid parent. Pass childId=null for creates.
   */
  private async assertValidParent(childId: string | null, parentId: string | null | undefined): Promise<void> {
    if (!parentId) return;
    if (childId && parentId === childId) {
      throw new Error('Working group cannot be its own parent');
    }

    // Fetch proposed parent's metadata (existence + committee_type + its own parent_id).
    const parentMeta = await query<WorkingGroup>(
      'SELECT id, committee_type, parent_id FROM working_groups WHERE id = $1',
      [parentId]
    );
    if (!parentMeta.rows[0]) {
      throw new Error(`Parent working group not found: ${parentId}`);
    }

    // Depth cap: we only allow two levels. If the proposed parent itself has a
    // parent, creating a grandchild is not allowed.
    if (parentMeta.rows[0].parent_id) {
      throw new Error('Working group hierarchy is limited to two levels');
    }

    // Committee type constraint: only working_group and governance can be parents.
    const parentType = parentMeta.rows[0].committee_type;
    if (parentType && !['working_group', 'governance'].includes(parentType)) {
      throw new Error(`Committee type '${parentType}' cannot have subgroups`);
    }

    // Walk up the parent chain to ensure the proposed parent isn't a descendant
    // of the child (which would create a cycle). Redundant with the two-level cap
    // but cheap insurance.
    if (childId) {
      const visited = new Set<string>();
      let cursor: string | null = parentId;
      while (cursor !== null) {
        const current: string = cursor;
        if (current === childId) {
          throw new Error('Cannot create a cycle in working group hierarchy');
        }
        if (visited.has(current)) {
          throw new Error('Cycle detected in working group hierarchy');
        }
        visited.add(current);
        const parentResult = await query<WorkingGroup>(
          'SELECT parent_id FROM working_groups WHERE id = $1',
          [current]
        );
        cursor = parentResult.rows[0]?.parent_id ?? null;
      }
    } else {
      // For creates, we already verified the parent exists above.
      const result = await query<{ id: string }>(
        'SELECT id FROM working_groups WHERE id = $1',
        [parentId]
      );
      if (!result.rows[0]) {
        throw new Error(`Parent working group not found: ${parentId}`);
      }
    }
  }

  // ============== Memberships ==============

  /**
   * Add a member to a working group
   */
  async addMembership(input: AddWorkingGroupMemberInput): Promise<WorkingGroupMembership> {
    await this.assertGenericMutationAllowed(input.working_group_id);
    // Resolve Slack IDs to canonical WorkOS IDs to prevent duplicates
    const canonicalUserId = await this.resolveToCanonicalUserId(input.workos_user_id);

    const guarded = await withActiveCredentialEventMutation(canonicalUserId, async (client) => {
      const result = await client.query<WorkingGroupMembership>(
        `INSERT INTO working_group_memberships (
          working_group_id, workos_user_id, user_email, user_name, user_org_name,
          workos_organization_id, added_by_user_id
        ) VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (working_group_id, workos_user_id)
        DO UPDATE SET status = 'active', updated_at = NOW()
        RETURNING *`,
        [
          input.working_group_id,
          canonicalUserId,
          input.user_email || null,
          input.user_name || null,
          input.user_org_name || null,
          input.workos_organization_id || null,
          input.added_by_user_id || null,
        ],
      );
      return result.rows[0];
    });
    if (!guarded.applied || !guarded.value) {
      throw new Error('Cannot add working-group authority to an inactive credential');
    }

    // Fire-and-forget journey recomputation
    const orgId = input.workos_organization_id || (await query<{ workos_organization_id: string }>(
      `SELECT workos_organization_id FROM organization_memberships WHERE workos_user_id = $1 LIMIT 1`,
      [canonicalUserId]
    )).rows[0]?.workos_organization_id;
    if (orgId) {
      computeJourneyStage(orgId, 'membership_change', `working_group:${input.working_group_id}`)
        .catch((err) => { logger.error({ err, workingGroupId: input.working_group_id }, 'Journey stage computation failed'); });
    }

    return guarded.value;
  }

  /**
   * Remove a member from a working group (soft delete by setting status to inactive)
   */
  async removeMembership(workingGroupId: string, userId: string): Promise<boolean> {
    await this.assertGenericMutationAllowed(workingGroupId);
    const canonicalUserId = await this.resolveToCanonicalUserId(userId);
    const result = await query(
      `UPDATE working_group_memberships
       SET status = 'inactive', updated_at = NOW()
       WHERE working_group_id = $1 AND workos_user_id = $2`,
      [workingGroupId, canonicalUserId]
    );

    // Fire-and-forget journey recomputation
    const orgResult = await query<{ workos_organization_id: string }>(
      `SELECT workos_organization_id FROM organization_memberships WHERE workos_user_id = $1 LIMIT 1`,
      [canonicalUserId]
    );
    if (orgResult.rows[0]) {
      computeJourneyStage(orgResult.rows[0].workos_organization_id, 'membership_change', `working_group:${workingGroupId}`)
        .catch((err) => { logger.error({ err, workingGroupId }, 'Journey stage computation failed'); });
    }

    return (result.rowCount || 0) > 0;
  }

  /**
   * Hard delete a membership record
   */
  async deleteMembership(workingGroupId: string, userId: string): Promise<boolean> {
    await this.assertGenericMutationAllowed(workingGroupId);
    const canonicalUserId = await this.resolveToCanonicalUserId(userId);
    const result = await query(
      `DELETE FROM working_group_memberships
       WHERE working_group_id = $1 AND workos_user_id = $2`,
      [workingGroupId, canonicalUserId]
    );

    // Fire-and-forget journey recomputation
    const orgResult = await query<{ workos_organization_id: string }>(
      `SELECT workos_organization_id FROM organization_memberships WHERE workos_user_id = $1 LIMIT 1`,
      [canonicalUserId]
    );
    if (orgResult.rows[0]) {
      computeJourneyStage(orgResult.rows[0].workos_organization_id, 'membership_change', `working_group:${workingGroupId}`)
        .catch((err) => { logger.error({ err, workingGroupId }, 'Journey stage computation failed'); });
    }

    return (result.rowCount || 0) > 0;
  }

  /**
   * Grant the fixed site-admin working-group membership and append its audit
   * record in one transaction. The group is resolved by its server-owned
   * slug; callers never supply a working-group ID for this authority.
   */
  async grantAAOAdminMembership(
    input: AAOAdminMembershipMutationInput,
  ): Promise<WorkingGroupMembership> {
    const targetUserId = await this.resolveToCanonicalUserId(input.targetUserId);
    const guarded = await withActiveCredentialEventMutation(targetUserId, async (client) => {
      const groupResult = await client.query<{ id: string }>(
        'SELECT id FROM working_groups WHERE slug = $1 FOR SHARE',
        [AAO_ADMIN_WORKING_GROUP_SLUG],
      );
      const group = groupResult.rows[0];
      if (!group) throw new Error('AAO admin working group not found');

      const membershipResult = await client.query<WorkingGroupMembership>(
        `INSERT INTO working_group_memberships (
          working_group_id, workos_user_id, added_by_user_id
        ) VALUES ($1, $2, $3)
        ON CONFLICT (working_group_id, workos_user_id)
        DO UPDATE SET status = 'active', updated_at = NOW(), added_by_user_id = EXCLUDED.added_by_user_id
        RETURNING *`,
        [group.id, targetUserId, input.actorUserId],
      );
      await client.query(
        `INSERT INTO aao_admin_access_events (
          event_type, actor_user_id, target_user_id, mechanism,
          actor_authorization_mechanism, reason
        ) VALUES ('granted', $1, $2, 'aao_admin_working_group', $3, $4)`,
        [input.actorUserId, targetUserId, input.actorAuthorizationMechanism, input.reason],
      );
      return membershipResult.rows[0];
    });
    if (!guarded.applied || !guarded.value) {
      throw new Error('Cannot grant AAO admin authority to an inactive credential');
    }
    return guarded.value;
  }

  /**
   * Revoke the fixed site-admin membership and preserve an immutable event
   * before committing the membership deletion.
   */
  async revokeAAOAdminMembership(input: AAOAdminMembershipMutationInput): Promise<string | null> {
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const groupResult = await client.query<{ id: string }>(
        'SELECT id FROM working_groups WHERE slug = $1 FOR SHARE',
        [AAO_ADMIN_WORKING_GROUP_SLUG],
      );
      const group = groupResult.rows[0];
      if (!group) throw new Error('AAO admin working group not found');

      const targetUserId = await this.resolveCanonicalUserIdWithClient(client, input.targetUserId);
      const deleted = await client.query<{ workos_user_id: string }>(
        `DELETE FROM working_group_memberships
         WHERE working_group_id = $1 AND workos_user_id = $2 AND status = 'active'
         RETURNING workos_user_id`,
        [group.id, targetUserId],
      );
      if (deleted.rowCount === 0) {
        await client.query('ROLLBACK');
        return null;
      }

      await client.query(
        `INSERT INTO aao_admin_access_events (
          event_type, actor_user_id, target_user_id, mechanism,
          actor_authorization_mechanism, reason
        ) VALUES ('revoked', $1, $2, 'aao_admin_working_group', $3, $4)`,
        [input.actorUserId, targetUserId, input.actorAuthorizationMechanism, input.reason],
      );
      await client.query('COMMIT');
      return targetUserId;
    } catch (error) {
      await client.query('ROLLBACK').catch((rollbackError) => {
        logger.warn({ err: rollbackError }, 'AAO admin revoke rollback failed');
      });
      throw error;
    } finally {
      client.release();
    }
  }

  private async resolveCanonicalUserIdWithClient(
    client: PoolClient,
    userId: string,
  ): Promise<string> {
    const result = await client.query<{ workos_user_id: string }>(
      `SELECT workos_user_id FROM slack_user_mappings
       WHERE slack_user_id = $1 AND workos_user_id IS NOT NULL`,
      [userId],
    );
    return result.rows[0]?.workos_user_id ?? userId;
  }

  /**
   * Get a specific membership
   */
  async getMembership(workingGroupId: string, userId: string): Promise<WorkingGroupMembership | null> {
    const canonicalUserId = await this.resolveToCanonicalUserId(userId);
    const result = await query<WorkingGroupMembership>(
      `SELECT * FROM working_group_memberships
       WHERE working_group_id = $1 AND workos_user_id = $2`,
      [workingGroupId, canonicalUserId]
    );
    return result.rows[0] || null;
  }

  /**
   * Check if user is a member of a working group
   */
  async isMember(workingGroupId: string, userId: string): Promise<boolean> {
    const canonicalUserId = await this.resolveToCanonicalUserId(userId);
    const result = await query(
      `SELECT 1 FROM working_group_memberships
       WHERE working_group_id = $1 AND workos_user_id = $2 AND status = 'active'
       LIMIT 1`,
      [workingGroupId, canonicalUserId]
    );
    return result.rows.length > 0;
  }

  /**
   * Get all working group IDs a user is a member of
   */
  async getWorkingGroupIdsByUser(userId: string): Promise<string[]> {
    const canonicalUserId = await this.resolveToCanonicalUserId(userId);
    const result = await query<{ working_group_id: string }>(
      `SELECT wgm.working_group_id
       FROM working_group_memberships wgm
       JOIN working_groups wg ON wg.id = wgm.working_group_id
       WHERE wgm.workos_user_id = $1
         AND wgm.status = 'active'
         AND wg.status = 'active'`,
      [canonicalUserId]
    );
    return result.rows.map(r => r.working_group_id);
  }

  /**
   * Get all memberships for a working group
   */
  async getMembershipsByWorkingGroup(workingGroupId: string): Promise<WorkingGroupMembership[]> {
    // Get memberships with user details from multiple sources:
    // 1. working_group_memberships.user_name (cached)
    // 2. users table (canonical from WorkOS)
    // 3. organization_memberships (older sync)
    // 4. Falls back to user_id if no name found
    const result = await query<WorkingGroupMembership>(
      `SELECT
         wgm.id,
         wgm.working_group_id,
         wgm.workos_user_id,
         wgm.workos_organization_id,
         wgm.added_by_user_id,
         wgm.status,
         wgm.joined_at,
         wgm.updated_at,
         wgm.interest_level,
         wgm.interest_source,
         COALESCE(
           NULLIF(wgm.user_name, ''),
           NULLIF(TRIM(CONCAT(u.first_name, ' ', u.last_name)), ''),
           NULLIF(TRIM(CONCAT(om.first_name, ' ', om.last_name)), ''),
           u.email,
           om.email,
           wgm.workos_user_id
         ) AS user_name,
         COALESCE(wgm.user_email, u.email, om.email) AS user_email,
         COALESCE(wgm.user_org_name, user_org.name, org.name) AS user_org_name,
         u.slug AS user_slug
       FROM working_group_memberships wgm
       LEFT JOIN users u ON wgm.workos_user_id = u.workos_user_id
       LEFT JOIN organizations user_org ON u.primary_organization_id = user_org.workos_organization_id
       LEFT JOIN LATERAL (
         SELECT om.first_name, om.last_name, om.email, om.workos_organization_id
         FROM organization_memberships om
         WHERE om.workos_user_id = wgm.workos_user_id
         ORDER BY om.created_at DESC
         LIMIT 1
       ) om ON true
       LEFT JOIN organizations org ON om.workos_organization_id = org.workos_organization_id
       WHERE wgm.working_group_id = $1 AND wgm.status = 'active'
       ORDER BY user_name, user_email`,
      [workingGroupId]
    );
    return result.rows;
  }

  /**
   * Count active members of a working group.
   */
  async countActiveMembers(workingGroupId: string): Promise<number> {
    const result = await query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
         FROM working_group_memberships
        WHERE working_group_id = $1 AND status = 'active'`,
      [workingGroupId]
    );
    return parseInt(result.rows[0]?.count || '0', 10);
  }

  /**
   * Active members of a working group who have opted into a public community
   * profile (users.is_public), projected to what the public people directory
   * already shows for them: first and last name, a non-personal primary
   * organization name, and the profile slug. Members without a public profile,
   * or without a first or last name on it, are omitted; no email, account, or
   * organization identifiers are selected.
   */
  async getPublicMemberProfilesByWorkingGroup(workingGroupId: string): Promise<PublicWorkingGroupMember[]> {
    const result = await query<PublicWorkingGroupMember>(
      `SELECT
         TRIM(CONCAT(u.first_name, ' ', u.last_name)) AS user_name,
         CASE WHEN o.is_personal THEN NULL ELSE o.name END AS user_org_name,
         u.slug AS user_slug
       FROM working_group_memberships wgm
       JOIN users u ON u.workos_user_id = wgm.workos_user_id
       LEFT JOIN organizations o ON o.workos_organization_id = u.primary_organization_id
       WHERE wgm.working_group_id = $1
         AND wgm.status = 'active'
         AND u.is_public = true
         AND NULLIF(TRIM(CONCAT(u.first_name, ' ', u.last_name)), '') IS NOT NULL
       ORDER BY user_name`,
      [workingGroupId]
    );
    return result.rows;
  }

  /**
   * Get all working groups a user is a member of
   */
  async getWorkingGroupsForUser(userId: string): Promise<WorkingGroup[]> {
    const result = await query<WorkingGroup>(
      `SELECT wg.* FROM working_groups wg
       INNER JOIN working_group_memberships wgm ON wg.id = wgm.working_group_id
       WHERE wgm.workos_user_id = $1 AND wgm.status = 'active' AND wg.status = 'active'
       ORDER BY wg.display_order, wg.name`,
      [userId]
    );
    return result.rows;
  }

  /**
   * Get all working groups that users from an organization are members of
   * (for displaying on org member profiles)
   */
  async getWorkingGroupsForOrganization(orgId: string): Promise<WorkingGroup[]> {
    const result = await query<WorkingGroup>(
      `SELECT DISTINCT wg.* FROM working_groups wg
       INNER JOIN working_group_memberships wgm ON wg.id = wgm.working_group_id
       WHERE wgm.workos_organization_id = $1 AND wgm.status = 'active' AND wg.status = 'active'
       ORDER BY wg.display_order, wg.name`,
      [orgId]
    );
    return result.rows;
  }

  // ============== Leaders ==============

  /**
   * Get leaders for a working group
   */
  async getLeaders(workingGroupId: string): Promise<WorkingGroupLeader[]> {
    // Get leaders with user details from multiple sources:
    // 1. working_group_memberships (if they're a member with cached name)
    // 2. users table (canonical user data synced from WorkOS)
    // 3. organization_memberships (older sync table)
    // 4. slack_user_mappings (Slack profile name for unmapped Slack users)
    // 5. Falls back to user_id if no name found
    //
    // canonical_user_id is resolved at read time via slack_user_mappings
    // to handle cases where leaders were added via Slack ID before linking WorkOS
    const result = await query<WorkingGroupLeader>(
      `SELECT
         wgl.user_id,
         COALESCE(sm.workos_user_id, wgl.user_id) AS canonical_user_id,
         COALESCE(
           NULLIF(wgm.user_name, ''),
           NULLIF(TRIM(CONCAT(u.first_name, ' ', u.last_name)), ''),
           NULLIF(TRIM(CONCAT(om.first_name, ' ', om.last_name)), ''),
           u.email,
           om.email,
           NULLIF(slack_profile.slack_real_name, ''),
           NULLIF(slack_profile.slack_display_name, ''),
           wgl.user_id
         ) AS name,
         COALESCE(wgm.user_org_name, user_org.name, org.name) AS org_name,
         wgl.created_at
       FROM working_group_leaders wgl
       -- sm: resolves Slack ID -> WorkOS ID (only for linked users)
       LEFT JOIN slack_user_mappings sm ON wgl.user_id = sm.slack_user_id AND sm.workos_user_id IS NOT NULL
       -- slack_profile: gets Slack profile name (for all Slack users, including unlinked)
       LEFT JOIN slack_user_mappings slack_profile ON wgl.user_id = slack_profile.slack_user_id
       LEFT JOIN working_group_memberships wgm ON COALESCE(sm.workos_user_id, wgl.user_id) = wgm.workos_user_id AND wgm.working_group_id = wgl.working_group_id
       LEFT JOIN users u ON COALESCE(sm.workos_user_id, wgl.user_id) = u.workos_user_id
       LEFT JOIN organizations user_org ON u.primary_organization_id = user_org.workos_organization_id
       LEFT JOIN LATERAL (
         SELECT om.first_name, om.last_name, om.email, om.workos_organization_id
         FROM organization_memberships om
         WHERE om.workos_user_id = COALESCE(sm.workos_user_id, wgl.user_id)
         ORDER BY om.created_at DESC
         LIMIT 1
       ) om ON true
       LEFT JOIN organizations org ON om.workos_organization_id = org.workos_organization_id
       WHERE wgl.working_group_id = $1
       ORDER BY wgl.created_at`,
      [workingGroupId]
    );

    return result.rows;
  }

  /**
   * Get leaders for multiple working groups in a single query (batch)
   */
  async getLeadersBatch(workingGroupIds: string[]): Promise<Map<string, WorkingGroupLeader[]>> {
    if (workingGroupIds.length === 0) {
      return new Map();
    }

    // canonical_user_id is resolved at read time via slack_user_mappings
    // to handle cases where leaders were added via Slack ID before linking WorkOS
    const result = await query<WorkingGroupLeader & { working_group_id: string }>(
      `SELECT
         wgl.working_group_id,
         wgl.user_id,
         COALESCE(sm.workos_user_id, wgl.user_id) AS canonical_user_id,
         COALESCE(
           NULLIF(wgm.user_name, ''),
           NULLIF(TRIM(CONCAT(u.first_name, ' ', u.last_name)), ''),
           NULLIF(TRIM(CONCAT(om.first_name, ' ', om.last_name)), ''),
           u.email,
           om.email,
           NULLIF(slack_profile.slack_real_name, ''),
           NULLIF(slack_profile.slack_display_name, ''),
           wgl.user_id
         ) AS name,
         COALESCE(wgm.user_org_name, user_org.name, org.name) AS org_name,
         wgl.created_at
       FROM working_group_leaders wgl
       -- sm: resolves Slack ID -> WorkOS ID (only for linked users)
       LEFT JOIN slack_user_mappings sm ON wgl.user_id = sm.slack_user_id AND sm.workos_user_id IS NOT NULL
       -- slack_profile: gets Slack profile name (for all Slack users, including unlinked)
       LEFT JOIN slack_user_mappings slack_profile ON wgl.user_id = slack_profile.slack_user_id
       LEFT JOIN working_group_memberships wgm ON COALESCE(sm.workos_user_id, wgl.user_id) = wgm.workos_user_id AND wgm.working_group_id = wgl.working_group_id
       LEFT JOIN users u ON COALESCE(sm.workos_user_id, wgl.user_id) = u.workos_user_id
       LEFT JOIN organizations user_org ON u.primary_organization_id = user_org.workos_organization_id
       LEFT JOIN LATERAL (
         SELECT om.first_name, om.last_name, om.email, om.workos_organization_id
         FROM organization_memberships om
         WHERE om.workos_user_id = COALESCE(sm.workos_user_id, wgl.user_id)
         ORDER BY om.created_at DESC
         LIMIT 1
       ) om ON true
       LEFT JOIN organizations org ON om.workos_organization_id = org.workos_organization_id
       WHERE wgl.working_group_id = ANY($1)
       ORDER BY wgl.created_at`,
      [workingGroupIds]
    );

    // Group by working_group_id
    const leadersByGroup = new Map<string, WorkingGroupLeader[]>();
    for (const row of result.rows) {
      const groupId = row.working_group_id;
      if (!leadersByGroup.has(groupId)) {
        leadersByGroup.set(groupId, []);
      }
      leadersByGroup.get(groupId)!.push({
        user_id: row.user_id,
        canonical_user_id: row.canonical_user_id,
        name: row.name,
        org_name: row.org_name,
        created_at: row.created_at,
      });
    }

    return leadersByGroup;
  }

  /**
   * Set leaders for a working group (replaces existing leaders).
   *
   * Only leaders being newly added receive authority here, so only they pass
   * the active-credential guard. Leaders the caller keeps are left as they
   * are: the admin UI re-sends the full leader list on every save, and a kept
   * legacy row (an unlinked Slack ID, or an account deleted since it was made
   * a leader) must not block unrelated edits such as the description
   * (adcp#9498). Removing leaders never needs the guard.
   */
  async setLeaders(workingGroupId: string, userIds: string[]): Promise<void> {
    await this.assertGenericMutationAllowed(workingGroupId);
    // Resolve all Slack IDs to canonical WorkOS IDs to prevent duplicates
    const canonicalUserIds = await Promise.all(
      userIds.map(id => this.resolveToCanonicalUserId(id))
    );
    // Dedupe in case multiple Slack IDs resolve to the same WorkOS ID
    const uniqueUserIds = [...new Set(canonicalUserIds)];
    const requested = new Set(uniqueUserIds);

    // Get old leaders before replacing (for journey recomputation), with the
    // same read-time Slack -> WorkOS resolution getLeaders() uses.
    const oldLeadersResult = await query<{ user_id: string; canonical_user_id: string }>(
      `SELECT wgl.user_id, COALESCE(sm.workos_user_id, wgl.user_id) AS canonical_user_id
         FROM working_group_leaders wgl
         LEFT JOIN slack_user_mappings sm
           ON wgl.user_id = sm.slack_user_id AND sm.workos_user_id IS NOT NULL
        WHERE wgl.working_group_id = $1`,
      [workingGroupId]
    );
    const oldLeaderIds = oldLeadersResult.rows.map(r => r.user_id);

    const keptRows = oldLeadersResult.rows.filter(
      r => requested.has(r.user_id) || requested.has(r.canonical_user_id),
    );
    const kept = new Set(keptRows.flatMap(r => [r.user_id, r.canonical_user_id]));
    const removedIds = oldLeaderIds.filter(id => !keptRows.some(r => r.user_id === id));
    const addedIds = uniqueUserIds.filter(id => !kept.has(id));

    if (addedIds.length === 0) {
      if (removedIds.length > 0) {
        await query(
          'DELETE FROM working_group_leaders WHERE working_group_id = $1 AND user_id = ANY($2)',
          [workingGroupId, removedIds],
        );
      }
    } else {
      const guarded = await withActiveCredentialSetMutation(addedIds, async (client) => {
        if (removedIds.length > 0) {
          await client.query(
            'DELETE FROM working_group_leaders WHERE working_group_id = $1 AND user_id = ANY($2)',
            [workingGroupId, removedIds],
          );
        }
        await client.query(
          `INSERT INTO working_group_leaders (working_group_id, user_id)
           SELECT $1, unnest($2::text[])
           ON CONFLICT DO NOTHING`,
          [workingGroupId, addedIds],
        );
        await client.query(
          `INSERT INTO working_group_memberships (working_group_id, workos_user_id, status)
           SELECT $1, unnest($2::text[]), 'active'
           ON CONFLICT (working_group_id, workos_user_id)
           DO UPDATE SET status = 'active', updated_at = NOW()`,
          [workingGroupId, addedIds],
        );
      });
      if (!guarded.applied) {
        throw new Error('Cannot assign leadership to an inactive credential');
      }
    }

    // Fire-and-forget journey recomputation for affected orgs
    const allAffectedUserIds = [...new Set([...oldLeaderIds, ...uniqueUserIds])];
    if (allAffectedUserIds.length > 0) {
      const orgResults = await query<{ workos_organization_id: string }>(
        `SELECT DISTINCT workos_organization_id FROM organization_memberships WHERE workos_user_id = ANY($1)`,
        [allAffectedUserIds]
      );
      for (const row of orgResults.rows) {
        computeJourneyStage(row.workos_organization_id, 'leadership_change', `working_group:${workingGroupId}`)
          .catch((err) => { logger.error({ err, workingGroupId }, 'Journey stage computation failed'); });
      }
    }
  }

  /**
   * Add a leader to a working group
   */
  async addLeader(
    workingGroupId: string,
    userId: string,
    externalClient?: PoolClient,
  ): Promise<void> {
    await this.assertGenericMutationAllowed(workingGroupId, externalClient);
    // Resolve Slack IDs to canonical WorkOS IDs to prevent duplicates
    const canonicalUserId = externalClient
      ? await this.resolveCanonicalUserIdWithClient(externalClient, userId)
      : await this.resolveToCanonicalUserId(userId);

    if (externalClient) {
      await externalClient.query(
        `INSERT INTO working_group_leaders (working_group_id, user_id)
         VALUES ($1, $2)
         ON CONFLICT DO NOTHING`,
        [workingGroupId, canonicalUserId],
      );
      await externalClient.query(
        `INSERT INTO working_group_memberships (working_group_id, workos_user_id, status)
         VALUES ($1, $2, 'active')
         ON CONFLICT (working_group_id, workos_user_id)
         DO UPDATE SET status = 'active', updated_at = NOW()`,
        [workingGroupId, canonicalUserId],
      );
      return;
    }

    const guarded = await withActiveCredentialEventMutation(canonicalUserId, async (client) => {
      await this.addLeader(workingGroupId, canonicalUserId, client);
    });
    if (!guarded.applied) {
      throw new Error('Cannot assign leadership to an inactive credential');
    }

    // Fire-and-forget journey recomputation
    const orgResult = await query<{ workos_organization_id: string }>(
      `SELECT workos_organization_id FROM organization_memberships WHERE workos_user_id = $1 LIMIT 1`,
      [canonicalUserId]
    );
    if (orgResult.rows[0]) {
      computeJourneyStage(orgResult.rows[0].workos_organization_id, 'leadership_change', `working_group:${workingGroupId}`)
        .catch((err) => { logger.error({ err, workingGroupId }, 'Journey stage computation failed'); });
    }

    // Award community points for leadership (fire-and-forget)
    new CommunityDatabase().awardPoints(canonicalUserId, 'wg_leadership', 30, workingGroupId, 'working_group')
      .catch((err) => { logger.error({ err, workingGroupId }, 'Failed to award leadership points'); });
  }

  /**
   * Remove a leader from a working group
   */
  async removeLeader(workingGroupId: string, userId: string): Promise<void> {
    await this.assertGenericMutationAllowed(workingGroupId);
    const canonicalUserId = await this.resolveToCanonicalUserId(userId);
    await query(
      'DELETE FROM working_group_leaders WHERE working_group_id = $1 AND user_id = $2',
      [workingGroupId, canonicalUserId]
    );

    // Fire-and-forget journey recomputation
    const orgResult = await query<{ workos_organization_id: string }>(
      `SELECT workos_organization_id FROM organization_memberships WHERE workos_user_id = $1 LIMIT 1`,
      [canonicalUserId]
    );
    if (orgResult.rows[0]) {
      computeJourneyStage(orgResult.rows[0].workos_organization_id, 'leadership_change', `working_group:${workingGroupId}`)
        .catch((err) => { logger.error({ err, workingGroupId }, 'Journey stage computation failed'); });
    }
  }

  /**
   * Check if a user is a leader of a working group
   * Handles both WorkOS and Slack user IDs by checking both directions of the mapping
   */
  async isLeader(workingGroupId: string, userId: string): Promise<boolean> {
    // Check if:
    // 1. The leader record has the user ID directly, OR
    // 2. The leader record has a Slack ID that maps to this WorkOS user ID
    const result = await query(
      `SELECT 1 FROM working_group_leaders wgl
       LEFT JOIN slack_user_mappings sm ON wgl.user_id = sm.slack_user_id AND sm.workos_user_id IS NOT NULL
       WHERE wgl.working_group_id = $1
         AND (wgl.user_id = $2 OR sm.workos_user_id = $2)
       LIMIT 1`,
      [workingGroupId, userId]
    );
    return result.rows.length > 0;
  }

  /**
   * Get all committees led by a user
   * Returns committees of all types where the user is a leader
   * Handles both WorkOS and Slack user IDs by checking both directions of the mapping
   */
  async getCommitteesLedByUser(userId: string): Promise<WorkingGroupWithMemberCount[]> {
    const result = await query<WorkingGroupWithMemberCount>(
      `SELECT wg.*, COUNT(DISTINCT wgm.id)::int AS member_count
       FROM working_groups wg
       INNER JOIN working_group_leaders wgl ON wg.id = wgl.working_group_id
       LEFT JOIN slack_user_mappings leader_sm ON wgl.user_id = leader_sm.slack_user_id AND leader_sm.workos_user_id IS NOT NULL
       LEFT JOIN slack_user_mappings input_sm ON input_sm.slack_user_id = $1 AND input_sm.workos_user_id IS NOT NULL
       LEFT JOIN working_group_memberships wgm ON wg.id = wgm.working_group_id AND wgm.status = 'active'
       WHERE (
         wgl.user_id = $1
         OR leader_sm.workos_user_id = $1
         OR wgl.user_id = input_sm.workos_user_id
       )
         AND wg.status = 'active'
       GROUP BY wg.id
       ORDER BY wg.display_order, wg.name`,
      [userId]
    );

    const groups = result.rows;
    const groupIds = groups.map(g => g.id);
    const leadersByGroup = await this.getLeadersBatch(groupIds);

    for (const group of groups) {
      group.leaders = leadersByGroup.get(group.id) || [];
    }

    return groups;
  }

  /**
   * Ensure leaders are members of their working group
   */
  async ensureLeadersAreMembers(workingGroupId: string): Promise<void> {
    const leaders = await this.getLeaders(workingGroupId);

    for (const leader of leaders) {
      const existing = await this.getMembership(workingGroupId, leader.user_id);
      if (!existing || existing.status !== 'active') {
        await this.addMembership({
          working_group_id: workingGroupId,
          workos_user_id: leader.user_id,
          user_name: leader.name,
          user_org_name: leader.org_name,
        });
      }
    }
  }

  /**
   * Search users across all member organizations (for leader selection)
   * Returns users with their organization info
   */
  async searchUsersForLeadership(searchTerm: string, limit: number = 20): Promise<Array<{
    user_id: string;
    email: string;
    name: string;
    org_id: string;
    org_name: string;
  }>> {
    // This queries the organization_memberships table to find users
    // and joins with organizations to get org names
    // Split search into words so "brian o" matches first_name=Brian + last_name=O'Kelley
    const words = searchTerm.trim().split(/\s+/).filter(w => w.length > 0).slice(0, 5);
    if (words.length === 0) {
      return [];
    }

    const conditions: string[] = [];
    const params: (string | number)[] = [];
    let paramIndex = 1;

    for (const word of words) {
      const pattern = `%${escapeLikePattern(word)}%`;
      conditions.push(
        `(om.email ILIKE $${paramIndex} OR om.first_name ILIKE $${paramIndex} OR om.last_name ILIKE $${paramIndex} OR o.name ILIKE $${paramIndex})`
      );
      params.push(pattern);
      paramIndex++;
    }

    params.push(limit);

    const result = await query<{
      user_id: string;
      email: string;
      name: string;
      org_id: string;
      org_name: string;
    }>(
      `SELECT DISTINCT
         om.workos_user_id AS user_id,
         om.email,
         COALESCE(om.first_name || ' ' || om.last_name, om.email) AS name,
         om.workos_organization_id AS org_id,
         o.name AS org_name
       FROM organization_memberships om
       INNER JOIN organizations o ON om.workos_organization_id = o.workos_organization_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY name
       LIMIT $${paramIndex}`,
      params
    );

    return result.rows;
  }

  /**
   * Get all users with their working group memberships (for admin users page)
   */
  async getAllUsersWithWorkingGroups(options: {
    search?: string;
    filterByGroup?: string; // working_group_id - show only members of this group
    filterNoGroups?: boolean; // show only users with no groups
  } = {}): Promise<Array<{
    user_id: string;
    email: string;
    name: string;
    org_id: string;
    org_name: string;
    working_groups: Array<{
      id: string;
      name: string;
      slug: string;
      is_private: boolean;
    }>;
  }>> {
    // First get all users from organization_memberships
    let userQuery = `
      SELECT DISTINCT
        om.workos_user_id AS user_id,
        om.email,
        COALESCE(NULLIF(TRIM(om.first_name || ' ' || om.last_name), ''), om.email) AS name,
        om.workos_organization_id AS org_id,
        o.name AS org_name
      FROM organization_memberships om
      INNER JOIN organizations o ON om.workos_organization_id = o.workos_organization_id
    `;

    const params: unknown[] = [];
    const conditions: string[] = [];
    let paramIndex = 1;

    if (options.search) {
      conditions.push(`(om.email ILIKE $${paramIndex} OR om.first_name ILIKE $${paramIndex} OR om.last_name ILIKE $${paramIndex} OR o.name ILIKE $${paramIndex})`);
      params.push(`%${escapeLikePattern(options.search)}%`);
      paramIndex++;
    }

    if (options.filterByGroup) {
      conditions.push(`EXISTS (
        SELECT 1 FROM working_group_memberships wgm
        WHERE wgm.workos_user_id = om.workos_user_id
          AND wgm.working_group_id = $${paramIndex}
          AND wgm.status = 'active'
      )`);
      params.push(options.filterByGroup);
    }

    if (options.filterNoGroups) {
      conditions.push(`NOT EXISTS (
        SELECT 1 FROM working_group_memberships wgm
        WHERE wgm.workos_user_id = om.workos_user_id AND wgm.status = 'active'
      )`);
    }

    if (conditions.length > 0) {
      userQuery += ` WHERE ${conditions.join(' AND ')}`;
    }

    userQuery += ` ORDER BY name`;

    const userResult = await query<{
      user_id: string;
      email: string;
      name: string;
      org_id: string;
      org_name: string;
    }>(userQuery, params);

    // Now get all working group memberships for these users
    const userIds = userResult.rows.map(u => u.user_id);
    if (userIds.length === 0) {
      return [];
    }

    const membershipResult = await query<{
      workos_user_id: string;
      working_group_id: string;
      group_name: string;
      group_slug: string;
      is_private: boolean;
    }>(
      `SELECT
         wgm.workos_user_id,
         wg.id AS working_group_id,
         wg.name AS group_name,
         wg.slug AS group_slug,
         wg.is_private
       FROM working_group_memberships wgm
       INNER JOIN working_groups wg ON wgm.working_group_id = wg.id
       WHERE wgm.workos_user_id = ANY($1)
         AND wgm.status = 'active'
         AND wg.status = 'active'
       ORDER BY wg.display_order, wg.name`,
      [userIds]
    );

    // Group memberships by user
    const membershipsByUser = new Map<string, Array<{
      id: string;
      name: string;
      slug: string;
      is_private: boolean;
    }>>();

    for (const m of membershipResult.rows) {
      if (!membershipsByUser.has(m.workos_user_id)) {
        membershipsByUser.set(m.workos_user_id, []);
      }
      membershipsByUser.get(m.workos_user_id)!.push({
        id: m.working_group_id,
        name: m.group_name,
        slug: m.group_slug,
        is_private: m.is_private,
      });
    }

    // Combine users with their working groups
    return userResult.rows.map(u => ({
      ...u,
      working_groups: membershipsByUser.get(u.user_id) || [],
    }));
  }

  /**
   * Get all working group memberships across all groups (for admin export/view)
   */
  async getAllMemberships(): Promise<Array<{
    user_id: string;
    user_email: string;
    user_name: string;
    user_org_name: string;
    city: string | null;
    country: string | null;
    working_group_id: string;
    working_group_name: string;
    working_group_slug: string;
    is_private: boolean;
    joined_at: Date;
  }>> {
    const result = await query<{
      user_id: string;
      user_email: string;
      user_name: string;
      user_org_name: string;
      city: string | null;
      country: string | null;
      working_group_id: string;
      working_group_name: string;
      working_group_slug: string;
      is_private: boolean;
      joined_at: Date;
    }>(
      `SELECT
         wgm.workos_user_id AS user_id,
         wgm.user_email,
         wgm.user_name,
         wgm.user_org_name,
         u.city,
         u.country,
         wg.id AS working_group_id,
         wg.name AS working_group_name,
         wg.slug AS working_group_slug,
         wg.is_private,
         wgm.joined_at
       FROM working_group_memberships wgm
       INNER JOIN working_groups wg ON wgm.working_group_id = wg.id
       LEFT JOIN users u ON u.workos_user_id = wgm.workos_user_id
       WHERE wgm.status = 'active' AND wg.status = 'active'
       ORDER BY wgm.user_name, wg.display_order, wg.name`
    );

    return result.rows;
  }

  // ============== Event Groups ==============

  /**
   * Create an event group linked to an event
   */
  async createEventGroup(input: {
    name: string;
    slug: string;
    description?: string;
    linked_event_id: string;
    event_start_date?: Date;
    event_end_date?: Date;
    slack_channel_url?: string;
    slack_channel_id?: string;
    leader_user_ids?: string[];
  }): Promise<WorkingGroup> {
    return this.createWorkingGroup({
      ...input,
      committee_type: 'industry_gathering',
      is_private: false,
      auto_archive_after_event: true,
    });
  }

  /**
   * Get industry gathering group by linked event ID
   */
  async getIndustryGatheringByEventId(eventId: string): Promise<WorkingGroup | null> {
    const result = await query<WorkingGroup>(
      `SELECT * FROM working_groups
       WHERE linked_event_id = $1 AND committee_type = 'industry_gathering'`,
      [eventId]
    );
    if (!result.rows[0]) return null;

    const workingGroup = result.rows[0];
    workingGroup.leaders = await this.getLeaders(workingGroup.id);
    return workingGroup;
  }

  /**
   * Get upcoming industry gatherings (that haven't ended yet)
   */
  async getUpcomingIndustryGatherings(): Promise<WorkingGroupWithMemberCount[]> {
    const result = await query<WorkingGroupWithMemberCount>(
      `SELECT wg.*, COUNT(wgm.id)::int AS member_count
       FROM working_groups wg
       LEFT JOIN working_group_memberships wgm ON wg.id = wgm.working_group_id AND wgm.status = 'active'
       WHERE wg.committee_type = 'industry_gathering'
         AND wg.status = 'active'
         AND (wg.event_end_date IS NULL OR wg.event_end_date >= CURRENT_DATE)
       GROUP BY wg.id
       ORDER BY wg.event_start_date ASC NULLS LAST`
    );

    const groups = result.rows;
    const groupIds = groups.map(g => g.id);
    const leadersByGroup = await this.getLeadersBatch(groupIds);

    for (const group of groups) {
      group.leaders = leadersByGroup.get(group.id) || [];
    }

    return groups;
  }

  /**
   * Get past industry gatherings (for archival reference)
   */
  async getPastIndustryGatherings(): Promise<WorkingGroupWithMemberCount[]> {
    const result = await query<WorkingGroupWithMemberCount>(
      `SELECT wg.*, COUNT(wgm.id)::int AS member_count
       FROM working_groups wg
       LEFT JOIN working_group_memberships wgm ON wg.id = wgm.working_group_id AND wgm.status = 'active'
       WHERE wg.committee_type = 'industry_gathering'
         AND wg.event_end_date < CURRENT_DATE
       GROUP BY wg.id
       ORDER BY wg.event_end_date DESC`
    );

    return result.rows;
  }

  // ============== Chapters ==============

  /**
   * Get all regional chapters
   */
  async getChapters(): Promise<WorkingGroupWithMemberCount[]> {
    return this.listWorkingGroups({
      status: 'active',
      committee_type: 'chapter',
      includePrivate: false,
    });
  }

  /**
   * Get chapters with their Slack channel info for outreach messages
   */
  async getChapterSlackLinks(): Promise<Array<{
    id: string;
    name: string;
    slug: string;
    region: string;
    slack_channel_url: string;
    slack_channel_id: string;
    member_count: number;
  }>> {
    const result = await query<{
      id: string;
      name: string;
      slug: string;
      region: string;
      slack_channel_url: string;
      slack_channel_id: string;
      member_count: number;
    }>(
      `SELECT
         wg.id,
         wg.name,
         wg.slug,
         wg.region,
         wg.slack_channel_url,
         wg.slack_channel_id,
         COUNT(wgm.id)::int AS member_count
       FROM working_groups wg
       LEFT JOIN working_group_memberships wgm ON wg.id = wgm.working_group_id AND wgm.status = 'active'
       WHERE wg.committee_type = 'chapter'
         AND wg.status = 'active'
         AND wg.slack_channel_id IS NOT NULL
       GROUP BY wg.id
       ORDER BY wg.region, wg.name`
    );

    return result.rows;
  }

  /**
   * Find chapters near a given city/region
   * Simple string matching for now - could be enhanced with geo lookup later
   */
  async findChaptersNearLocation(city: string): Promise<WorkingGroupWithMemberCount[]> {
    // Escape LIKE wildcards to prevent pattern injection
    const escapedCity = escapeLikePattern(city.toLowerCase());

    const result = await query<WorkingGroupWithMemberCount>(
      `SELECT wg.*, COUNT(wgm.id)::int AS member_count
       FROM working_groups wg
       LEFT JOIN working_group_memberships wgm ON wg.id = wgm.working_group_id AND wgm.status = 'active'
       WHERE wg.committee_type = 'chapter'
         AND wg.status = 'active'
         AND (LOWER(wg.region) LIKE $1 OR LOWER(wg.name) LIKE $1)
       GROUP BY wg.id
       ORDER BY wg.name`,
      [`%${escapedCity}%`]
    );

    return result.rows;
  }

  /**
   * Create a new regional chapter with Slack channel
   */
  async createChapter(input: {
    name: string;
    slug: string;
    region: string;
    description?: string;
    slack_channel_url?: string;
    slack_channel_id?: string;
    founding_member_id?: string;
  }): Promise<WorkingGroup> {
    const chapter = await this.createWorkingGroup({
      name: input.name,
      slug: input.slug,
      region: input.region,
      description: input.description || `Connect with AgenticAdvertising.org members in the ${input.region} area.`,
      slack_channel_url: input.slack_channel_url,
      slack_channel_id: input.slack_channel_id,
      committee_type: 'chapter',
      is_private: false,
      leader_user_ids: input.founding_member_id ? [input.founding_member_id] : undefined,
    });

    return chapter;
  }

  /**
   * Create a new industry gathering (temporary committee for conferences/events)
   */
  async createIndustryGathering(input: {
    name: string;
    slug: string;
    description?: string;
    slack_channel_url?: string;
    slack_channel_id?: string;
    start_date: Date;
    end_date?: Date;
    location: string;
    website_url?: string;
    logo_url?: string;
    founding_member_id?: string;
  }): Promise<WorkingGroup> {
    // Generate the full slug: industry-gatherings/YYYY/name
    const year = input.start_date.getFullYear();
    const fullSlug = `industry-gatherings/${year}/${input.slug}`;

    const gathering = await this.createWorkingGroup({
      name: input.name,
      slug: fullSlug,
      description: input.description || `Connect with AgenticAdvertising.org members at ${input.name}.`,
      slack_channel_url: input.slack_channel_url,
      slack_channel_id: input.slack_channel_id,
      committee_type: 'industry_gathering',
      is_private: false,
      event_start_date: input.start_date,
      event_end_date: input.end_date,
      event_location: input.location,
      website_url: input.website_url,
      logo_url: input.logo_url,
      auto_archive_after_event: true,
      leader_user_ids: input.founding_member_id ? [input.founding_member_id] : undefined,
    });

    return gathering;
  }

  /**
   * Get all active industry gatherings
   */
  async getIndustryGatherings(): Promise<WorkingGroupWithMemberCount[]> {
    const result = await query<WorkingGroupWithMemberCount>(
      `SELECT wg.*, COUNT(wgm.id)::int AS member_count
       FROM working_groups wg
       LEFT JOIN working_group_memberships wgm ON wgm.working_group_id = wg.id AND wgm.status = 'active'
       WHERE wg.committee_type = 'industry_gathering'
         AND wg.status = 'active'
       GROUP BY wg.id
       ORDER BY wg.event_start_date DESC NULLS LAST, wg.name ASC`
    );
    return result.rows;
  }

  // ============== Membership with Interest Tracking ==============

  /**
   * Add a member with interest level tracking (for event groups)
   */
  async addMembershipWithInterest(input: AddWorkingGroupMemberInput & {
    interest_level?: EventInterestLevel;
    interest_source?: EventInterestSource;
  }): Promise<WorkingGroupMembership> {
    await this.assertGenericMutationAllowed(input.working_group_id);
    // Resolve Slack IDs to canonical WorkOS IDs to prevent duplicates
    const canonicalUserId = await this.resolveToCanonicalUserId(input.workos_user_id);

    const guarded = await withActiveCredentialEventMutation(canonicalUserId, async (client) => {
      const result = await client.query<WorkingGroupMembership>(
        `INSERT INTO working_group_memberships (
          working_group_id, workos_user_id, user_email, user_name, user_org_name,
          workos_organization_id, added_by_user_id, interest_level, interest_source
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT (working_group_id, workos_user_id)
        DO UPDATE SET
          status = 'active',
          interest_level = COALESCE(EXCLUDED.interest_level, working_group_memberships.interest_level),
          interest_source = COALESCE(EXCLUDED.interest_source, working_group_memberships.interest_source),
          updated_at = NOW()
        RETURNING *`,
        [
          input.working_group_id,
          canonicalUserId,
          input.user_email || null,
          input.user_name || null,
          input.user_org_name || null,
          input.workos_organization_id || null,
          input.added_by_user_id || null,
          input.interest_level || null,
          input.interest_source || null,
        ],
      );
      return result.rows[0];
    });
    if (!guarded.applied || !guarded.value) {
      throw new Error('Cannot add working-group authority to an inactive credential');
    }
    return guarded.value;
  }

  /**
   * Update member interest level
   */
  async updateMemberInterest(
    workingGroupId: string,
    userId: string,
    interestLevel: EventInterestLevel
  ): Promise<WorkingGroupMembership | null> {
    const result = await query<WorkingGroupMembership>(
      `UPDATE working_group_memberships
       SET interest_level = $3, updated_at = NOW()
       WHERE working_group_id = $1 AND workos_user_id = $2
       RETURNING *`,
      [workingGroupId, userId, interestLevel]
    );

    return result.rows[0] || null;
  }

  /**
   * Get members of an event group with interest level stats
   */
  async getEventGroupAttendees(workingGroupId: string): Promise<{
    members: WorkingGroupMembership[];
    stats: {
      total: number;
      attending: number;
      interested: number;
      maybe: number;
    };
  }> {
    const members = await this.getMembershipsByWorkingGroup(workingGroupId);

    const stats = {
      total: members.length,
      attending: members.filter(m => m.interest_level === 'attending').length,
      interested: members.filter(m => m.interest_level === 'interested').length,
      maybe: members.filter(m => m.interest_level === 'maybe').length,
    };

    return { members, stats };
  }

  // ============== Committee Documents ==============

  /**
   * Create a new committee document
   */
  async createDocument(input: CreateCommitteeDocumentInput): Promise<CommitteeDocument> {
    // Detect document type from URL or file name
    const documentType = input.document_type
      || (input.document_url ? this.detectDocumentType(input.document_url) : null)
      || (input.file_name ? this.detectDocumentTypeFromFilename(input.file_name) : null)
      || 'other';

    if (input.file_data) {
      // Uploaded file: store binary data directly
      const result = await query<CommitteeDocument>(
        `INSERT INTO committee_documents (
          working_group_id, title, description, document_url, document_type,
          display_order, is_featured, added_by_user_id,
          file_data, file_name, file_mime_type
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        RETURNING id, working_group_id, title, description, document_url, document_type,
          display_order, is_featured, content_hash, last_content, last_indexed_at,
          last_modified_at, document_summary, summary_generated_at, index_status,
          index_error, added_by_user_id, file_name, file_mime_type, created_at, updated_at`,
        [
          input.working_group_id,
          input.title,
          input.description || null,
          input.document_url || null,
          documentType,
          input.display_order ?? 0,
          input.is_featured ?? false,
          input.added_by_user_id || null,
          input.file_data,
          input.file_name || null,
          input.file_mime_type || null,
        ]
      );
      return result.rows[0];
    }

    const result = await query<CommitteeDocument>(
      `INSERT INTO committee_documents (
        working_group_id, title, description, document_url, document_type,
        display_order, is_featured, added_by_user_id
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING *`,
      [
        input.working_group_id,
        input.title,
        input.description || null,
        input.document_url || null,
        documentType,
        input.display_order ?? 0,
        input.is_featured ?? false,
        input.added_by_user_id || null,
      ]
    );

    return result.rows[0];
  }

  /**
   * Get the raw file data for an uploaded document
   */
  async getDocumentFileData(id: string, workingGroupId: string): Promise<{ file_data: Buffer; file_mime_type: string; file_name: string } | null> {
    const result = await query<{ file_data: Buffer; file_mime_type: string; file_name: string }>(
      `SELECT file_data, file_mime_type, file_name FROM committee_documents WHERE id = $1 AND working_group_id = $2 AND file_data IS NOT NULL`,
      [id, workingGroupId]
    );
    return result.rows[0] || null;
  }

  /**
   * Detect document type from URL
   */
  private detectDocumentType(url: string): string {
    try {
      const parsed = new URL(url);
      if (parsed.hostname === 'docs.google.com') {
        if (parsed.pathname.includes('/document/')) return 'google_doc';
        if (parsed.pathname.includes('/spreadsheets/')) return 'google_sheet';
      }
      if (parsed.hostname === 'drive.google.com') return 'google_doc';
      if (url.toLowerCase().endsWith('.pdf')) return 'pdf';
      if (url.toLowerCase().endsWith('.pptx')) return 'pptx';
      if (url.toLowerCase().endsWith('.xlsx')) return 'xlsx';
      if (url.toLowerCase().endsWith('.docx')) return 'docx';
      return 'external_link';
    } catch {
      return 'external_link';
    }
  }

  /**
   * Detect document type from filename
   */
  private detectDocumentTypeFromFilename(filename: string): string {
    const lower = filename.toLowerCase();
    if (lower.endsWith('.pdf')) return 'pdf';
    if (lower.endsWith('.pptx')) return 'pptx';
    if (lower.endsWith('.xlsx')) return 'xlsx';
    if (lower.endsWith('.docx')) return 'docx';
    return 'other';
  }

  /**
   * Get document by ID
   */
  async getDocumentById(id: string): Promise<(CommitteeDocument & { has_file_data: boolean }) | null> {
    const result = await query<CommitteeDocument & { has_file_data: boolean }>(
      `SELECT id, working_group_id, title, description, document_url, document_type,
              display_order, is_featured, content_hash, last_content, last_indexed_at,
              last_modified_at, document_summary, summary_generated_at, index_status,
              index_error, added_by_user_id, file_name, file_mime_type, created_at, updated_at,
              (file_data IS NOT NULL) AS has_file_data
       FROM committee_documents WHERE id = $1`,
      [id]
    );
    return result.rows[0] || null;
  }

  /**
   * Get all successfully indexed documents with their content and working group context.
   * Used by the docs indexer to include working group content in search results.
   *
   * Excludes documents from private working groups — those are committee-internal
   * and must not surface to anonymous web-chat callers via search_docs/get_doc.
   */
  async getIndexedDocumentsWithContent(): Promise<Array<CommitteeDocument & { working_group_name: string; working_group_slug: string }>> {
    const result = await query<CommitteeDocument & { working_group_name: string; working_group_slug: string }>(
      `SELECT cd.id, cd.working_group_id, cd.title, cd.description, cd.document_url,
              cd.document_type, cd.display_order, cd.is_featured, cd.content_hash,
              cd.last_content, cd.last_indexed_at, cd.last_modified_at, cd.document_summary,
              cd.summary_generated_at, cd.index_status, cd.index_error, cd.added_by_user_id,
              cd.file_name, cd.file_mime_type, cd.created_at, cd.updated_at,
              wg.name AS working_group_name, wg.slug AS working_group_slug
       FROM committee_documents cd
       JOIN working_groups wg ON wg.id = cd.working_group_id
       WHERE cd.index_status = 'success'
         AND cd.last_content IS NOT NULL
         AND LENGTH(cd.last_content) > 100
         AND wg.status = 'active'
         AND wg.is_private = false
       ORDER BY cd.last_modified_at DESC NULLS LAST`,
      []
    );
    return result.rows;
  }

  /**
   * Get all documents for a working group
   */
  async getDocumentsByWorkingGroup(workingGroupId: string): Promise<CommitteeDocument[]> {
    const result = await query<CommitteeDocument>(
      `SELECT id, working_group_id, title, description, document_url, document_type,
              display_order, is_featured, content_hash, last_content, last_indexed_at,
              last_modified_at, document_summary, summary_generated_at, index_status,
              index_error, added_by_user_id, file_name, file_mime_type, created_at, updated_at
       FROM committee_documents
       WHERE working_group_id = $1
       ORDER BY is_featured DESC, display_order ASC, created_at DESC`,
      [workingGroupId]
    );
    return result.rows;
  }

  /**
   * Get documents that need indexing (pending or due for refresh)
   */
  async getDocumentsPendingIndex(limit = 50): Promise<(CommitteeDocument & { has_file_data: boolean })[]> {
    const result = await query<CommitteeDocument & { has_file_data: boolean }>(
      `SELECT cd.id, cd.working_group_id, cd.title, cd.description, cd.document_url,
              cd.document_type, cd.display_order, cd.is_featured, cd.content_hash,
              cd.last_content, cd.last_indexed_at, cd.last_modified_at, cd.document_summary,
              cd.summary_generated_at, cd.index_status, cd.index_error, cd.added_by_user_id,
              cd.file_name, cd.file_mime_type, cd.created_at, cd.updated_at,
              (cd.file_data IS NOT NULL) AS has_file_data
       FROM committee_documents cd
       JOIN working_groups wg ON wg.id = cd.working_group_id
       WHERE wg.status = 'active'
         AND cd.document_type IN ('google_doc', 'google_sheet', 'pdf', 'pptx', 'xlsx', 'docx')
         AND (
           (cd.index_status IN ('pending', 'success') AND (cd.last_indexed_at IS NULL OR cd.last_indexed_at < NOW() - INTERVAL '1 hour'))
           OR (cd.index_status = 'error' AND cd.last_indexed_at < NOW() - INTERVAL '6 hours')
         )
       ORDER BY cd.last_indexed_at ASC NULLS FIRST
       LIMIT $1`,
      [limit]
    );
    return result.rows;
  }

  /**
   * Update document with new indexed content
   */
  async updateDocumentIndex(
    id: string,
    contentHash: string,
    content: string,
    status: DocumentIndexStatus,
    error?: string
  ): Promise<CommitteeDocument | null> {
    const result = await query<CommitteeDocument>(
      `UPDATE committee_documents
       SET content_hash = $2::varchar(64),
           last_content = $3,
           index_status = $4,
           index_error = $5,
           last_indexed_at = NOW(),
           last_modified_at = CASE
             WHEN content_hash IS DISTINCT FROM $2::varchar(64) THEN NOW()
             ELSE last_modified_at
           END
       WHERE id = $1
       RETURNING *`,
      [id, contentHash, content, status, error || null]
    );
    return result.rows[0] || null;
  }

  /**
   * Update document summary
   */
  async updateDocumentSummary(id: string, summary: string): Promise<CommitteeDocument | null> {
    const result = await query<CommitteeDocument>(
      `UPDATE committee_documents
       SET document_summary = $2, summary_generated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [id, summary]
    );
    return result.rows[0] || null;
  }

  /**
   * Update a document
   */
  async updateDocument(id: string, updates: UpdateCommitteeDocumentInput): Promise<CommitteeDocument | null> {
    const setClauses: string[] = [];
    const params: unknown[] = [];
    let paramIndex = 1;

    const fieldMap: Record<string, string> = {
      title: 'title',
      description: 'description',
      document_url: 'document_url',
      document_type: 'document_type',
      display_order: 'display_order',
      is_featured: 'is_featured',
    };

    for (const [key, value] of Object.entries(updates)) {
      const columnName = fieldMap[key];
      if (!columnName) continue;

      setClauses.push(`${columnName} = $${paramIndex}`);
      params.push(value ?? null);
      paramIndex++;
    }

    if (setClauses.length === 0) {
      return this.getDocumentById(id);
    }

    params.push(id);
    const result = await query<CommitteeDocument>(
      `UPDATE committee_documents SET ${setClauses.join(', ')}
       WHERE id = $${paramIndex}
       RETURNING *`,
      params
    );

    return result.rows[0] || null;
  }

  /**
   * Delete a document
   */
  async deleteDocument(id: string): Promise<boolean> {
    const result = await query(
      'DELETE FROM committee_documents WHERE id = $1',
      [id]
    );
    return (result.rowCount ?? 0) > 0;
  }

  // ============== Committee Summaries ==============

  /**
   * Create a new summary (marks previous of same type as superseded)
   */
  async createSummary(
    workingGroupId: string,
    summaryType: CommitteeSummaryType,
    summaryText: string,
    inputSources: Array<{ type: string; id: string; title: string }>,
    timePeriodStart?: Date,
    timePeriodEnd?: Date,
    generatedBy = 'addie'
  ): Promise<CommitteeSummary> {
    // Mark previous current summaries of this type as superseded
    await query(
      `UPDATE committee_summaries
       SET is_current = FALSE, superseded_at = NOW()
       WHERE working_group_id = $1
         AND summary_type = $2
         AND is_current = TRUE`,
      [workingGroupId, summaryType]
    );

    const result = await query<CommitteeSummary>(
      `INSERT INTO committee_summaries (
        working_group_id, summary_type, summary_text, input_sources,
        time_period_start, time_period_end, generated_by, is_current
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE)
      RETURNING *`,
      [
        workingGroupId,
        summaryType,
        summaryText,
        JSON.stringify(inputSources),
        timePeriodStart || null,
        timePeriodEnd || null,
        generatedBy,
      ]
    );

    // Update superseded_by on old summaries
    if (result.rows[0]) {
      await query(
        `UPDATE committee_summaries
         SET superseded_by = $1
         WHERE working_group_id = $2
           AND summary_type = $3
           AND is_current = FALSE
           AND superseded_by IS NULL`,
        [result.rows[0].id, workingGroupId, summaryType]
      );
    }

    return result.rows[0];
  }

  /**
   * Get current summary of a specific type
   */
  async getCurrentSummary(
    workingGroupId: string,
    summaryType: CommitteeSummaryType
  ): Promise<CommitteeSummary | null> {
    const result = await query<CommitteeSummary>(
      `SELECT * FROM committee_summaries
       WHERE working_group_id = $1
         AND summary_type = $2
         AND is_current = TRUE`,
      [workingGroupId, summaryType]
    );
    return result.rows[0] || null;
  }

  /**
   * Get all current summaries for a working group
   */
  async getCurrentSummaries(workingGroupId: string): Promise<CommitteeSummary[]> {
    const result = await query<CommitteeSummary>(
      `SELECT * FROM committee_summaries
       WHERE working_group_id = $1 AND is_current = TRUE
       ORDER BY summary_type`,
      [workingGroupId]
    );
    return result.rows;
  }

  /**
   * Get working groups that need summary refresh
   */
  async getWorkingGroupsNeedingSummaryRefresh(limit = 20): Promise<string[]> {
    const result = await query<{ id: string }>(
      `SELECT wg.id
       FROM working_groups wg
       LEFT JOIN committee_summaries cs ON cs.working_group_id = wg.id
         AND cs.summary_type = 'activity'
         AND cs.is_current = TRUE
       WHERE wg.status = 'active'
         AND wg.committee_type != 'industry_gathering'
         AND (
           cs.id IS NULL
           OR cs.generated_at < NOW() - INTERVAL '24 hours'
         )
       ORDER BY cs.generated_at ASC NULLS FIRST
       LIMIT $1`,
      [limit]
    );
    return result.rows.map(r => r.id);
  }

  // ============== Document Activity ==============

  /**
   * Log document activity
   */
  async logDocumentActivity(
    documentId: string,
    workingGroupId: string,
    activityType: DocumentActivityType,
    contentHashBefore?: string,
    contentHashAfter?: string,
    changeSummary?: string
  ): Promise<CommitteeDocumentActivity> {
    const result = await query<CommitteeDocumentActivity>(
      `INSERT INTO committee_document_activity (
        document_id, working_group_id, activity_type,
        content_hash_before, content_hash_after, change_summary
      ) VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING *`,
      [
        documentId,
        workingGroupId,
        activityType,
        contentHashBefore || null,
        contentHashAfter || null,
        changeSummary || null,
      ]
    );
    return result.rows[0];
  }

  /**
   * Get recent activity for a working group
   */
  async getRecentActivity(workingGroupId: string, limit = 20): Promise<CommitteeDocumentActivity[]> {
    const result = await query<CommitteeDocumentActivity>(
      `SELECT cda.*, cd.title as document_title
       FROM committee_document_activity cda
       JOIN committee_documents cd ON cd.id = cda.document_id
       WHERE cda.working_group_id = $1
       ORDER BY cda.detected_at DESC
       LIMIT $2`,
      [workingGroupId, limit]
    );
    return result.rows;
  }

  // --- Document Assets ---

  async createDocumentAsset(asset: {
    document_id: string;
    working_group_id: string;
    filename: string;
    mime_type: string;
    width?: number;
    height?: number;
    file_size: number;
    asset_data: Buffer;
    page_number?: number;
    extraction_order: number;
  }): Promise<{ id: string }> {
    const result = await query<{ id: string }>(
      `INSERT INTO committee_document_assets
         (document_id, working_group_id, filename, mime_type, width, height, file_size, asset_data, page_number, extraction_order)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING id`,
      [
        asset.document_id, asset.working_group_id, asset.filename,
        asset.mime_type, asset.width || null, asset.height || null,
        asset.file_size, asset.asset_data, asset.page_number || null,
        asset.extraction_order,
      ]
    );
    return result.rows[0];
  }

  async getDocumentAssetMetadata(id: string): Promise<{ mime_type: string; working_group_id: string } | null> {
    const result = await query<{ mime_type: string; working_group_id: string }>(
      `SELECT cda.mime_type, cda.working_group_id
       FROM committee_document_assets cda
       JOIN committee_documents cd
         ON cd.id = cda.document_id
        AND cd.working_group_id = cda.working_group_id
       WHERE cda.id = $1`,
      [id]
    );
    return result.rows[0] || null;
  }

  async getDocumentAssetData(id: string, workingGroupId: string): Promise<{ asset_data: Buffer; mime_type: string } | null> {
    const result = await query<{ asset_data: Buffer; mime_type: string }>(
      `SELECT cda.asset_data, cda.mime_type
       FROM committee_document_assets cda
       JOIN committee_documents cd
         ON cd.id = cda.document_id
        AND cd.working_group_id = cda.working_group_id
       WHERE cda.id = $1 AND cda.working_group_id = $2`,
      [id, workingGroupId]
    );
    return result.rows[0] || null;
  }

  async getDocumentAssets(documentId: string, workingGroupId: string): Promise<Array<{
    id: string;
    filename: string;
    mime_type: string;
    width: number | null;
    height: number | null;
    description: string | null;
    page_number: number | null;
    extraction_order: number;
  }>> {
    const result = await query<{
      id: string;
      filename: string;
      mime_type: string;
      width: number | null;
      height: number | null;
      description: string | null;
      page_number: number | null;
      extraction_order: number;
    }>(
      `SELECT id, filename, mime_type, width, height, description, page_number, extraction_order
       FROM committee_document_assets cda
       WHERE cda.document_id = $1
         AND cda.working_group_id = $2
         AND EXISTS (
           SELECT 1 FROM committee_documents cd
           WHERE cd.id = cda.document_id
             AND cd.working_group_id = cda.working_group_id
         )
       ORDER BY cda.extraction_order`,
      [documentId, workingGroupId]
    );
    return result.rows;
  }

  async deleteDocumentAssets(documentId: string): Promise<number> {
    const result = await query(
      `DELETE FROM committee_document_assets WHERE document_id = $1`,
      [documentId]
    );
    return result.rowCount ?? 0;
  }

  async updateAssetDescription(id: string, description: string): Promise<void> {
    await query(
      `UPDATE committee_document_assets SET description = $2, description_generated_at = NOW() WHERE id = $1`,
      [id, description]
    );
  }

  async getAssetsWithoutDescriptions(limit = 10): Promise<Array<{
    id: string;
    document_id: string;
    filename: string;
    mime_type: string;
    asset_data: Buffer;
  }>> {
    const result = await query<{
      id: string;
      document_id: string;
      filename: string;
      mime_type: string;
      asset_data: Buffer;
    }>(
      `SELECT id, document_id, filename, mime_type, asset_data
       FROM committee_document_assets
       WHERE description IS NULL
       ORDER BY created_at
       LIMIT $1`,
      [limit]
    );
    return result.rows;
  }
}
