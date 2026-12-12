/**
 * /video/lab runs both pipelines from one page. These tests execute the
 * page's own scripts against a parsed DOM to prove the LiveKit switch is
 * hidden by default and that the Daily/Tavus path is unchanged whichever
 * mode the server allows.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';
import { describe, expect, it, vi } from 'vitest';

const PUBLIC_DIR = path.resolve(__dirname, '../../public');
const PAGE = readFileSync(path.join(PUBLIC_DIR, 'video-lab.html'), 'utf8');
const LIVEKIT_SCRIPT = readFileSync(path.join(PUBLIC_DIR, 'js/video-lab-livekit.js'), 'utf8');

type FetchCall = { url: string; method: string; body?: string; keepalive?: boolean };
const ROOM = 'addie-11111111-1111-4111-8111-111111111111';

function inlineScript(): string {
  const scripts = [...parseHTML(PAGE).document.querySelectorAll('script')].filter((el) => !el.hasAttribute('src'));
  expect(scripts).toHaveLength(1);
  return scripts[0].textContent ?? '';
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
};

/** Boot the page with the given /status answer and record every fetch. */
async function bootPage(
  status: { available: boolean; tavus_event_session?: boolean },
  options: { livekitSession?: boolean; eventSession?: boolean; livekitClient?: unknown; tavusEventMode?: string } = {},
) {
  const { document } = parseHTML(PAGE);
  const calls: FetchCall[] = [];
  const fetch = vi.fn(async (url: string, init?: { method?: string; body?: string; keepalive?: boolean }) => {
    calls.push({ url, method: init?.method ?? 'GET', body: init?.body, keepalive: init?.keepalive });
    if (url.endsWith('/livekit/status')) return new Response(JSON.stringify(status), { status: 200 });
    if (url === '/api/addie/video/session') {
      return new Response(JSON.stringify({
        conversation_url: 'https://tavus.daily.co/room',
        conversation_id: 'addie-11111111-1111-4111-8111-111111111111',
        thread_id: 't',
      }), { status: 200 });
    }
    if (url === '/api/admin/addie/video/event-session') {
      return new Response(JSON.stringify({
        ...(options.tavusEventMode ? { mode: options.tavusEventMode } : {}),
        conversation_url: 'https://tavus.daily.co/event-room',
        conversation_id: ROOM,
        thread_id: 't',
        max_call_duration: 900,
      }), { status: 200 });
    }
    if (url.endsWith('/livekit/session') && options.livekitSession) {
      return new Response(JSON.stringify({
        server_url: 'wss://lab.livekit.cloud', participant_token: 'jwt', conversation_id: ROOM, thread_id: 't',
      }), { status: 200 });
    }
    if (url.endsWith('/livekit/event-session') && options.eventSession) {
      return new Response(JSON.stringify({
        mode: 'event', server_url: 'wss://lab.livekit.cloud', participant_token: 'jwt', conversation_id: ROOM, thread_id: 't',
      }), { status: 200 });
    }
    if (url.endsWith('/end')) return new Response(JSON.stringify({ ended: true }), { status: 200 });
    return new Response(JSON.stringify({ error: 'unexpected' }), { status: 500 });
  });
  const dailyCall = { on: vi.fn(), join: vi.fn(async () => undefined), participants: () => ({}) };
  const DailyIframe = { createCallObject: vi.fn(() => dailyCall) };
  const listeners: Record<string, Array<() => unknown>> = {};

  const context = vm.createContext({
    document,
    window: undefined as unknown,
    navigator: { mediaDevices: { enumerateDevices: async () => [] }, sendBeacon: vi.fn() },
    localStorage: { getItem: () => null, setItem: () => undefined },
    location: { search: '' },
    URLSearchParams,
    MediaStream: class {},
    fetch,
    DailyIframe,
    LivekitClient: options.livekitClient,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    JSON,
    Promise,
    Error,
  });
  const win = context as unknown as Record<string, unknown>;
  win.window = context;
  win.addEventListener = (type: string, fn: () => unknown) => { (listeners[type] ??= []).push(fn); };
  // Route document-level DOMContentLoaded registration through the same table.
  const originalAdd = document.addEventListener.bind(document);
  document.addEventListener = ((type: string, fn: () => unknown, ...rest: unknown[]) => {
    if (type === 'DOMContentLoaded') (listeners.DOMContentLoaded ??= []).push(fn);
    else originalAdd(type, fn as EventListener, ...(rest as []));
  }) as typeof document.addEventListener;

  vm.runInContext(LIVEKIT_SCRIPT, context);
  vm.runInContext(inlineScript(), context);
  await Promise.all((listeners.DOMContentLoaded ?? []).map((fn) => fn()));
  await flush();
  return { document, calls, DailyIframe, dailyCall, context: win, listeners };
}

async function clickJoin(document: Document) {
  const join = document.getElementById('join-btn') as HTMLButtonElement;
  join.disabled = false;
  join.dispatchEvent(new (document.defaultView as unknown as { Event: typeof Event }).Event('click'));
  await flush();
}

describe('/video/lab LiveKit mode switch', () => {
  it('keeps the Daily SDK and the Tavus session endpoint, and loads the LiveKit bundle as a separate script', () => {
    expect(PAGE).toContain('<script src="https://unpkg.com/@daily-co/daily-js"></script>');
    expect(PAGE).toContain("fetch('/api/addie/video/session'");
    expect(PAGE.indexOf('<script src="/js/video-lab-livekit.js"></script>')).toBeLessThan(PAGE.indexOf('<script>\n'));
    // Pinned SDK with subresource integrity, loaded only on demand.
    expect(LIVEKIT_SCRIPT).toContain('livekit-client@2.25.0/dist/livekit-client.umd.js');
    expect(LIVEKIT_SCRIPT).toMatch(/SDK_INTEGRITY = 'sha384-[A-Za-z0-9+/=]+'/);
  });

  it('hides the switch for callers the server does not allow, and stays on Tavus', async () => {
    const { document, calls, DailyIframe, context } = await bootPage({ available: false });
    expect((document.getElementById('lab-mode') as HTMLFieldSetElement).hidden).toBe(true);
    (document.getElementById('mode-livekit') as HTMLInputElement).checked = true;

    await clickJoin(document);

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'GET /api/addie/video/lab/livekit/status',
      'POST /api/addie/video/session',
    ]);
    expect(DailyIframe.createCallObject).toHaveBeenCalledTimes(1);
    expect((context.AddieLiveKitLab as { isSelected(): boolean }).isSelected()).toBe(false);
    expect(document.head.querySelector('script[src*="livekit-client"]')).toBeNull();
  });

  it('shows the switch to allowed admins but defaults to the unchanged Tavus flow', async () => {
    const { document, calls, DailyIframe } = await bootPage({ available: true });
    expect((document.getElementById('lab-mode') as HTMLFieldSetElement).hidden).toBe(false);
    // linkedom does not reflect the checked attribute into the property.
    expect(document.getElementById('mode-tavus')?.hasAttribute('checked')).toBe(true);
    expect(document.getElementById('mode-livekit')?.hasAttribute('checked')).toBe(false);

    await clickJoin(document);

    const tavusCall = calls.find((c) => c.url === '/api/addie/video/session');
    expect(tavusCall?.method).toBe('POST');
    expect(calls.some((c) => c.url.includes('/livekit/session'))).toBe(false);
    expect(DailyIframe.createCallObject).toHaveBeenCalledTimes(1);
    expect(document.getElementById('lab-title')?.textContent).toBe('Video chat with Addie · Daily SDK');
  });

  it('routes the join to the LiveKit session endpoint only when LiveKit is selected', async () => {
    const { document, calls, DailyIframe } = await bootPage({ available: true }, { livekitClient: {} });
    const livekit = document.getElementById('mode-livekit') as HTMLInputElement;
    livekit.checked = true;
    (document.getElementById('mode-tavus') as HTMLInputElement).checked = false;
    livekit.dispatchEvent(new (document.defaultView as unknown as { Event: typeof Event }).Event('change'));
    expect(document.getElementById('lab-title')?.textContent).toBe('Video chat with Addie · LiveKit pipeline');

    await clickJoin(document);

    expect(calls.some((c) => c.method === 'POST' && c.url === '/api/addie/video/lab/livekit/session')).toBe(true);
    expect(calls.some((c) => c.url === '/api/addie/video/session')).toBe(false);
    expect(DailyIframe.createCallObject).not.toHaveBeenCalled();
  });

  it('ends the server session when the LiveKit start fails after the session exists', async () => {
    const livekitClient = {
      RoomEvent: {},
      Room: class {
        on() {}
        async connect() { throw new Error('signal connection failed'); }
        disconnect() {}
      },
    };
    const { document, calls } = await bootPage({ available: true }, { livekitSession: true, livekitClient });
    (document.getElementById('mode-livekit') as HTMLInputElement).checked = true;

    await clickJoin(document);

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'GET /api/addie/video/lab/livekit/status',
      'POST /api/addie/video/lab/livekit/session',
      `POST /api/addie/video/lab/livekit/session/${ROOM}/end`,
    ]);
  });

  it('ends the Tavus session on tab close with a keepalive fetch that csrf.js can sign', async () => {
    const { document, calls, listeners } = await bootPage({ available: false });
    await clickJoin(document);
    await Promise.all((listeners.beforeunload ?? []).map((fn) => fn()));

    const end = calls.find((c) => c.url === `/api/addie/video/session/${ROOM}/end`);
    expect(end).toEqual({ url: `/api/addie/video/session/${ROOM}/end`, method: 'POST', body: undefined, keepalive: true });
  });

  it('offers the guest (knowledge-only) session to admins, on by default, and shows the server-confirmed indicator', async () => {
    const pending = new Promise(() => undefined);
    const livekitClient = { RoomEvent: {}, Room: class { on() {} connect() { return pending; } disconnect() {} } };
    const { document, calls } = await bootPage({ available: true }, { eventSession: true, livekitClient });
    const guest = document.getElementById('lk-guest-session') as HTMLInputElement;
    // linkedom does not reflect the checked attribute; browsers do.
    expect(guest.hasAttribute('checked')).toBe(true);
    expect((document.getElementById('lk-guest-pill') as HTMLElement).hidden).toBe(true);

    const livekit = document.getElementById('mode-livekit') as HTMLInputElement;
    livekit.checked = true;
    guest.checked = true;
    livekit.dispatchEvent(new (document.defaultView as unknown as { Event: typeof Event }).Event('change'));
    expect((document.getElementById('lk-guest-row') as HTMLElement).hidden).toBe(false);

    await clickJoin(document);

    const post = calls.find((c) => c.method === 'POST' && c.url.startsWith('/api/addie/video/lab/livekit/'));
    expect(post?.url).toBe('/api/addie/video/lab/livekit/event-session');
    expect(JSON.parse(post!.body!)).not.toHaveProperty('maxDurationSec');
    expect(calls.some((c) => c.url === '/api/addie/video/lab/livekit/session')).toBe(false);
    expect((document.getElementById('lk-guest-pill') as HTMLElement).hidden).toBe(false);
  });

  it('never shows the Tavus guest control to callers the server does not mark as admins', async () => {
    const { document, calls } = await bootPage({ available: false });
    expect((document.getElementById('lab-mode') as HTMLFieldSetElement).hidden).toBe(true);
    expect((document.getElementById('tavus-guest-row') as HTMLElement).hidden).toBe(true);
    // Even a checked box the server never offered cannot reroute the join.
    (document.getElementById('tavus-guest-session') as HTMLInputElement).checked = true;

    await clickJoin(document);

    expect(calls.some((c) => c.url === '/api/admin/addie/video/event-session')).toBe(false);
    expect(calls.some((c) => c.method === 'POST' && c.url === '/api/addie/video/session')).toBe(true);
  });

  it('offers admins the Tavus guest session, on by default, without a LiveKit choice when LiveKit is unconfigured', async () => {
    const { document } = await bootPage({ available: false, tavus_event_session: true });
    expect((document.getElementById('lab-mode') as HTMLFieldSetElement).hidden).toBe(false);
    expect((document.getElementById('mode-livekit-label') as HTMLElement).hidden).toBe(true);
    const row = document.getElementById('tavus-guest-row') as HTMLElement;
    expect(row.hidden).toBe(false);
    expect(row.textContent).toContain('Guest session (knowledge-only, 15 min)');
    // linkedom does not reflect the checked attribute; browsers do.
    expect(document.getElementById('tavus-guest-session')?.hasAttribute('checked')).toBe(true);
  });

  it('starts a Tavus guest session on the admin event route and shows the confirmed indicator', async () => {
    const { document, calls, DailyIframe, dailyCall } = await bootPage(
      { available: true, tavus_event_session: true },
      { tavusEventMode: 'event' },
    );
    (document.getElementById('tavus-guest-session') as HTMLInputElement).checked = true;
    expect((document.getElementById('lk-guest-pill') as HTMLElement).hidden).toBe(true);

    await clickJoin(document);

    const post = calls.find((c) => c.method === 'POST' && c.url === '/api/admin/addie/video/event-session');
    expect(post).toBeDefined();
    // The server applies its 15-minute default; the page sends no duration or member-only settings.
    const body = JSON.parse(post!.body!);
    expect(body).not.toHaveProperty('maxDurationSec');
    expect(body).not.toHaveProperty('greenscreen');
    expect(body.label).toBe('Addie lab guest session');
    expect(calls.some((c) => c.url === '/api/addie/video/session')).toBe(false);
    expect(calls.some((c) => c.url.includes('/livekit/session') || c.url.includes('/livekit/event-session'))).toBe(false);
    expect(DailyIframe.createCallObject).toHaveBeenCalledTimes(1);
    expect(dailyCall.join).toHaveBeenCalledWith(expect.objectContaining({ url: 'https://tavus.daily.co/event-room' }));
    expect((document.getElementById('lk-guest-pill') as HTMLElement).hidden).toBe(false);
  });

  it('shows no indicator unless the server confirms event mode', async () => {
    const { document, calls } = await bootPage({ available: false, tavus_event_session: true });
    (document.getElementById('tavus-guest-session') as HTMLInputElement).checked = true;

    await clickJoin(document);

    expect(calls.some((c) => c.url === '/api/admin/addie/video/event-session')).toBe(true);
    expect((document.getElementById('lk-guest-pill') as HTMLElement).hidden).toBe(true);
  });

  it('keeps the member Tavus flow when the admin turns the guest toggle off', async () => {
    const { document, calls } = await bootPage({ available: false, tavus_event_session: true });
    (document.getElementById('tavus-guest-session') as HTMLInputElement).checked = false;

    await clickJoin(document);

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'GET /api/addie/video/lab/livekit/status',
      'POST /api/addie/video/session',
    ]);
    expect((document.getElementById('lk-guest-pill') as HTMLElement).hidden).toBe(true);
  });

  it('ends a Tavus guest session from the page and on tab close', async () => {
    const { document, calls, listeners } = await bootPage({ available: false, tavus_event_session: true }, { tavusEventMode: 'event' });
    (document.getElementById('tavus-guest-session') as HTMLInputElement).checked = true;
    await clickJoin(document);
    await Promise.all((listeners.beforeunload ?? []).map((fn) => fn()));
    expect(calls.find((c) => c.url === `/api/addie/video/session/${ROOM}/end`))
      .toEqual({ url: `/api/addie/video/session/${ROOM}/end`, method: 'POST', body: undefined, keepalive: true });

    document.getElementById('leave-btn')!.dispatchEvent(new (document.defaultView as unknown as { Event: typeof Event }).Event('click'));
    await flush();
    expect(calls.filter((c) => c.url === `/api/addie/video/session/${ROOM}/end` && !c.keepalive)).toHaveLength(1);
    expect((document.getElementById('lk-guest-pill') as HTMLElement).hidden).toBe(true);
  });

  describe('Briefing for Addie', () => {
    const change = (document: Document, id: string) =>
      document.getElementById(id)!.dispatchEvent(new (document.defaultView as unknown as { Event: typeof Event }).Event('change'));

    it('is hidden unless a guest session is selected, and counts characters', async () => {
      const { document } = await bootPage({ available: true, tavus_event_session: true }, { livekitClient: {} });
      const row = document.getElementById('guest-briefing-row') as HTMLElement;
      const tavusGuest = document.getElementById('tavus-guest-session') as HTMLInputElement;

      tavusGuest.checked = false;
      change(document, 'tavus-guest-session');
      expect(row.hidden).toBe(true);

      tavusGuest.checked = true;
      change(document, 'tavus-guest-session');
      expect(row.hidden).toBe(false);

      const livekit = document.getElementById('mode-livekit') as HTMLInputElement;
      livekit.checked = true;
      (document.getElementById('lk-guest-session') as HTMLInputElement).checked = false;
      change(document, 'mode-livekit');
      expect(row.hidden).toBe(true);
      (document.getElementById('lk-guest-session') as HTMLInputElement).checked = true;
      change(document, 'lk-guest-session');
      expect(row.hidden).toBe(false);

      const box = document.getElementById('guest-briefing') as HTMLTextAreaElement;
      expect(box.getAttribute('maxlength')).toBe('2000');
      box.value = 'Twelve facts';
      box.dispatchEvent(new (document.defaultView as unknown as { Event: typeof Event }).Event('input'));
      expect(document.getElementById('guest-briefing-count')?.textContent).toBe('12');
    });

    it('sends the briefing with a Tavus guest session only', async () => {
      const guestPage = await bootPage({ available: false, tavus_event_session: true }, { tavusEventMode: 'event' });
      (guestPage.document.getElementById('tavus-guest-session') as HTMLInputElement).checked = true;
      (guestPage.document.getElementById('guest-briefing') as HTMLTextAreaElement).value = '  Fact one.  ';
      await clickJoin(guestPage.document);
      const guestPost = guestPage.calls.find((c) => c.url === '/api/admin/addie/video/event-session');
      expect(JSON.parse(guestPost!.body!).briefing).toBe('Fact one.');

      const memberPage = await bootPage({ available: false, tavus_event_session: true });
      (memberPage.document.getElementById('tavus-guest-session') as HTMLInputElement).checked = false;
      (memberPage.document.getElementById('guest-briefing') as HTMLTextAreaElement).value = 'Fact one.';
      await clickJoin(memberPage.document);
      const memberPost = memberPage.calls.find((c) => c.url === '/api/addie/video/session');
      expect(JSON.parse(memberPost!.body!)).not.toHaveProperty('briefing');
    });

    it('sends the briefing with a LiveKit guest session only', async () => {
      const pending = new Promise(() => undefined);
      const livekitClient = { RoomEvent: {}, Room: class { on() {} connect() { return pending; } disconnect() {} } };
      const guestPage = await bootPage({ available: true }, { eventSession: true, livekitClient });
      (guestPage.document.getElementById('mode-livekit') as HTMLInputElement).checked = true;
      (guestPage.document.getElementById('lk-guest-session') as HTMLInputElement).checked = true;
      (guestPage.document.getElementById('guest-briefing') as HTMLTextAreaElement).value = 'Fact one.';
      await clickJoin(guestPage.document);
      const guestPost = guestPage.calls.find((c) => c.url === '/api/addie/video/lab/livekit/event-session');
      expect(JSON.parse(guestPost!.body!).briefing).toBe('Fact one.');

      const memberPage = await bootPage({ available: true }, { livekitSession: true, livekitClient });
      (memberPage.document.getElementById('mode-livekit') as HTMLInputElement).checked = true;
      (memberPage.document.getElementById('lk-guest-session') as HTMLInputElement).checked = false;
      (memberPage.document.getElementById('guest-briefing') as HTMLTextAreaElement).value = 'Fact one.';
      await clickJoin(memberPage.document);
      const memberPost = memberPage.calls.find((c) => c.url === '/api/addie/video/lab/livekit/session');
      expect(JSON.parse(memberPost!.body!)).not.toHaveProperty('briefing');
    });
  });

  it('keeps the guest toggle hidden in Tavus mode', async () => {
    const { document } = await bootPage({ available: true });
    expect((document.getElementById('lk-guest-row') as HTMLElement).hidden).toBe(true);
  });
});
