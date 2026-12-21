import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const html = readFileSync(new URL('../../public/team.html', import.meta.url), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/i)?.[1];
const membersUrl = '/api/organizations/org_test/members';
const target = {
  id: 'om_target', user_id: 'user_target', email: 'member@example.test',
  role: 'member', seat_type: 'community_only', status: 'active', created_at: '2026-01-01',
};
const actor = { ...target, id: 'om_admin', user_id: 'user_admin', email: 'admin@example.test', role: 'admin' };

function setup(mutate: (url: string, options?: RequestInit) => Promise<Response>, readMembers: () => Response) {
  if (!script) throw new Error('Team page script missing');
  const button = { disabled: false };
  const confirm = vi.fn(() => true);
  const checkboxes: Array<{ value: string; checked: boolean; disabled: boolean }> = [];
  function createElement() {
    const listeners = new Map<string, (event: unknown) => Promise<void>>();
    const classes = new Set<string>();
    const children: Array<{ textContent: string }> = [];
    return {
      value: '', innerHTML: '', textContent: '', dataset: {}, style: { display: 'none' },
      children,
      append: (child: { textContent: string }) => children.push(child),
      replaceChildren: () => { children.length = 0; },
      classList: { add: classes.add.bind(classes), remove: classes.delete.bind(classes), contains: classes.has.bind(classes) },
      addEventListener: (name: string, callback: (event: unknown) => Promise<void>) => listeners.set(name, callback),
      listener: (name: string) => listeners.get(name)!,
      querySelector: () => button,
    };
  }
  const elements = new Map<string, ReturnType<typeof createElement>>();
  function element(id: string) {
    if (!elements.has(id)) elements.set(id, createElement());
    return elements.get(id)!;
  }

  const fetch = vi.fn(async (url: string, options?: RequestInit) => {
    if (url.startsWith(`${membersUrl}/`)) return mutate(url, options);
    if (url === membersUrl) return readMembers();
    return Response.json({});
  });
  const page = runInNewContext(script.replace(/loadUserData\(\);\s*$/, '') + `
    currentOrg = 'org_test';
    currentUserRole = 'admin';
    currentUser = { id: 'user_admin' };
    ({ openEditRoleModal, openRemoveModal, confirmRemoveMember, loadTeamMembers });
  `, {
    document: {
      getElementById: element,
      querySelectorAll: (selector: string) => selector === '#membersTableBody .bulk-member-checkbox' ? checkboxes : [],
      addEventListener: vi.fn(),
      createElement: () => ({
        textContent: '',
        get innerHTML() {
          return this.textContent.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
        },
      }),
    },
    window: { location: new URL('https://example.test/team'), history: { replaceState: vi.fn() } },
    fetch, URL, URLSearchParams, AbortController, setTimeout, clearTimeout,
    console: { error: vi.fn() }, alert: vi.fn(), confirm,
  }, { timeout: 1000 });

  return {
    fetch, element, button, confirm,
    async edit() {
      page.openEditRoleModal(target.id, target.email, target.role, target.seat_type, false);
      element('editRole').value = 'admin';
      element('editSeatType').value = 'contributor';
      const form = element('editRoleForm');
      await form.listener('submit')({ preventDefault() {}, currentTarget: form });
    },
    async remove() {
      page.openRemoveModal(target.id, target.email, target.user_id);
      await page.confirmRemoveMember(button);
    },
    async bulk(action: string, ids: string[]) {
      await page.loadTeamMembers();
      checkboxes.push(...ids.map(value => ({ value, checked: true, disabled: false })));
      element('bulkMemberAction').value = action;
      await element('bulkMemberForm').listener('submit')({ preventDefault() {} });
    },
  };
}

const promoted = { ...target, role: 'admin', seat_type: 'contributor' };
const list = (...members: Array<typeof target>) => Response.json({ members });
const requiresReconciliation = async () => Response.json({ reconciliation_required: true }, { status: 503 });

describe('team member changes', () => {
  it('shows the edited role and seat when the API could not confirm an applied change', async () => {
    const page = setup(requiresReconciliation, () => list(actor, promoted));
    await page.edit();

    expect(page.fetch).toHaveBeenNthCalledWith(1, `${membersUrl}/${target.id}`, expect.objectContaining({ method: 'PATCH' }));
    expect(page.fetch).toHaveBeenNthCalledWith(2, membersUrl, expect.objectContaining({ cache: 'no-store' }));
    expect(page.element('membersTableBody').innerHTML).toContain('data-role="admin"');
    expect(page.element('editRoleModal').classList.contains('show')).toBe(false);
    expect(page.element('editRoleError').style.display).toBe('none');
    expect(page.element('memberChangeStatus').style.display).toBe('block');
    expect(page.element('bulkMemberAction')).toHaveProperty('disabled', false);
    expect(page.element('selectAllBulkMembers')).toHaveProperty('disabled', false);
  });

  it.each([
    ['returned an unconfirmed outcome', requiresReconciliation],
    ['lost its response', async () => { throw new Error('Connection lost'); }],
  ] as const)('shows the updated list after a removal that %s', async (_description, mutate) => {
    const page = setup(mutate, () => list(actor));
    await page.remove();

    expect(page.fetch).toHaveBeenNthCalledWith(1, `${membersUrl}/${target.id}`, expect.objectContaining({ method: 'DELETE' }));
    expect(page.fetch).toHaveBeenNthCalledWith(2, membersUrl, expect.objectContaining({ cache: 'no-store' }));
    expect(page.element('membersTableBody').innerHTML).toContain(actor.email);
    expect(page.element('membersTableBody').innerHTML).not.toContain(target.email);
    expect(page.element('removeModal').classList.contains('show')).toBe(false);
    expect(page.element('memberChangeStatus').style.display).toBe('block');
  });

  it('keeps an edit unconfirmed when only the role changed', async () => {
    const page = setup(requiresReconciliation, () => list(actor, { ...target, role: 'admin' }));
    await page.edit();

    expect(page.element('membersTableBody').innerHTML).toContain('data-role="admin"');
    expect(page.element('editRoleModal').classList.contains('show')).toBe(true);
    expect(page.element('editRoleError').textContent).toContain('could not be confirmed');
    expect(page.button.disabled).toBe(false);
  });

  it.each([
    () => list(actor, { ...target, id: 'om_replacement' }),
    () => new Response(null, { status: 503 }),
    () => Response.json({}),
  ])('keeps a removal unconfirmed without a fresh list showing the user absent', async (readMembers) => {
    const page = setup(requiresReconciliation, readMembers);
    await page.remove();

    expect(page.element('removeModal').classList.contains('show')).toBe(true);
    expect(page.element('removeMemberError').textContent).toContain('could not be confirmed');
    expect(page.element('memberChangeStatus').style.display).toBe('none');
  });

  it('preserves a definite permission error without a second request', async () => {
    const page = setup(async () => Response.json({ message: 'Only owners can remove admins' }, { status: 403 }), () => list(actor));
    await page.remove();

    expect(page.fetch).toHaveBeenCalledTimes(1);
    expect(page.element('removeMemberError').textContent).toBe('Only owners can remove admins');
  });

  it('refreshes the list after a successful edit without requiring a response body', async () => {
    const page = setup(async () => new Response(null, { status: 204 }), () => list(actor, promoted));
    await page.edit();

    expect(page.element('membersTableBody').innerHTML).toContain('data-role="admin"');
    expect(page.element('editRoleModal').classList.contains('show')).toBe(false);
    expect(page.element('memberChangeStatus').style.display).toBe('none');
  });

  it('verifies a write that never settles instead of locking later changes', async () => {
    vi.useFakeTimers();
    try {
      const hang = (_url: string, options?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')));
      });
      const page = setup(hang, () => list(actor, promoted));
      const pending = page.edit();
      await vi.advanceTimersByTimeAsync(30_000);
      await pending;

      expect(page.fetch).toHaveBeenNthCalledWith(2, membersUrl, expect.objectContaining({ cache: 'no-store' }));
      expect(page.element('membersTableBody').innerHTML).toContain('data-role="admin"');
      expect(page.element('memberChangeStatus').style.display).toBe('block');
      expect(page.button.disabled).toBe(false);

      // The page is not wedged: a later change dispatches a new write.
      const writes = page.fetch.mock.calls.filter(([url]) => url === `${membersUrl}/${target.id}`).length;
      const next = page.remove();
      await vi.advanceTimersByTimeAsync(30_000);
      await next;
      expect(page.fetch.mock.calls.filter(([url]) => url === `${membersUrl}/${target.id}`).length).toBe(writes + 1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('bulk team member changes', () => {
  const admin = { ...promoted, id: 'om_peer', user_id: 'user_peer', email: 'peer@example.test' };
  const owner = { ...admin, id: 'om_owner', user_id: 'user_owner', email: 'owner@example.test', role: 'owner' };

  it('reports confirmed, rejected and unconfirmed removals and refreshes the whole list once', async () => {
    const third = { ...target, id: 'om_third', user_id: 'user_third', email: 'third@example.test' };
    const applied = vi.fn(async (url: string) => {
      if (url.endsWith(admin.id)) return Response.json({ error: 'access_denied' }, { status: 403 });
      if (url.endsWith(third.id)) return requiresReconciliation();
      return new Response(null, { status: 204 });
    });
    const read = vi.fn()
      .mockReturnValueOnce(list(actor, target, admin, owner, third))
      .mockReturnValueOnce(list(actor, admin, owner));
    const page = setup(applied, read);
    await page.bulk('remove', [target.id, admin.id, owner.id, third.id]);

    expect(page.confirm).toHaveBeenCalledWith('Remove 3 selected members from this organization?');
    expect(applied.mock.calls.map(([url]) => url)).toEqual([target, admin, third].map(member => `${membersUrl}/${member.id}`));
    expect(read).toHaveBeenCalledTimes(2);
    expect(page.element('bulkMemberSummary').textContent).toBe('1 completed, 1 rejected, 1 unconfirmed.');
    expect(page.element('bulkMemberDetails').children.map(child => child.textContent)).toEqual([
      'member@example.test — Removed',
      'peer@example.test — Permission denied',
      'third@example.test — Requested change is visible in the member list. Full completion remains unconfirmed',
    ]);
    expect(page.element('membersTableBody').innerHTML).not.toContain(target.email);
  });

  it('makes no writes when the admin cancels the removal', async () => {
    const mutate = vi.fn();
    const page = setup(mutate, () => list(actor, target));
    page.confirm.mockReturnValue(false);
    await page.bulk('remove', [target.id]);

    expect(mutate).not.toHaveBeenCalled();
  });

  it('sends only the requested field for a role or seat update', async () => {
    const mutate = vi.fn(async () => new Response(null, { status: 204 }));
    const page = setup(mutate, () => list(actor, target));
    await page.bulk('admin', [target.id]);
    await page.bulk('contributor', [target.id]);

    expect(mutate).toHaveBeenNthCalledWith(1, `${membersUrl}/${target.id}`, expect.objectContaining({
      method: 'PATCH', body: JSON.stringify({ role: 'admin' }),
    }));
    expect(mutate).toHaveBeenNthCalledWith(2, `${membersUrl}/${target.id}`, expect.objectContaining({
      method: 'PATCH', body: JSON.stringify({ seat_type: 'contributor' }),
    }));
    expect(page.confirm).not.toHaveBeenCalled();
  });
});
