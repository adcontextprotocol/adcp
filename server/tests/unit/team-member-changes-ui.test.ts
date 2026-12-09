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

function setup(mutate: (options?: RequestInit) => Promise<Response>, readMembers: () => Response) {
  if (!script) throw new Error('Team page script missing');
  const button = { disabled: false };
  function createElement() {
    const listeners = new Map<string, (event: unknown) => Promise<void>>();
    const classes = new Set<string>();
    return {
      value: '', innerHTML: '', textContent: '', dataset: {}, style: { display: 'none' },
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
    if (url === `${membersUrl}/${target.id}`) return mutate(options);
    if (url === membersUrl) return readMembers();
    return Response.json({});
  });
  const page = runInNewContext(script.replace(/loadUserData\(\);\s*$/, '') + `
    currentOrg = 'org_test';
    currentUserRole = 'admin';
    currentUser = { id: 'user_admin' };
    ({ openEditRoleModal, openRemoveModal, confirmRemoveMember });
  `, {
    document: {
      getElementById: element,
      querySelectorAll: () => [],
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
    console: { error: vi.fn() }, alert: vi.fn(),
  }, { timeout: 1000 });

  return {
    fetch, element, button,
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
      const hang = (options?: RequestInit) => new Promise<Response>((_resolve, reject) => {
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
