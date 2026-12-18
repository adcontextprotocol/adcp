import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { HTTPServer } from '../../src/http.js';

const ORIGINAL_WORKOS_ENV = vi.hoisted(() => ({
  apiKey: process.env.WORKOS_API_KEY,
  clientId: process.env.WORKOS_CLIENT_ID,
}));

vi.hoisted(() => {
  process.env.WORKOS_API_KEY = process.env.WORKOS_API_KEY || 'sk_test_adcp_docs_redirect_route';
  process.env.WORKOS_CLIENT_ID = process.env.WORKOS_CLIENT_ID || 'client_test_adcp_docs_redirect_route';
});

vi.mock('../../src/config.js', async () => {
  const actual = await vi.importActual('../../src/config.js');
  return {
    ...actual,
    getDatabaseConfig: vi.fn().mockReturnValue({
      connectionString: 'postgresql://localhost/test',
    }),
  };
});

vi.mock('../../src/db/client.js', () => ({
  initializeDatabase: vi.fn(),
  getPool: vi.fn().mockReturnValue({ query: vi.fn() }),
  isDatabaseInitialized: vi.fn().mockReturnValue(true),
  closeDatabase: vi.fn(),
  healthCheck: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/db/migrate.js', () => ({
  runMigrations: vi.fn().mockResolvedValue(undefined),
}));

const DOCS_ORIGIN = 'https://docs.adcontextprotocol.org';

describe('adcontextprotocol.org /docs redirect (real server)', () => {
  let server: HTTPServer | undefined;

  afterEach(async () => {
    await server?.stop();
    server = undefined;
    if (ORIGINAL_WORKOS_ENV.apiKey === undefined) {
      delete process.env.WORKOS_API_KEY;
    } else {
      process.env.WORKOS_API_KEY = ORIGINAL_WORKOS_ENV.apiKey;
    }
    if (ORIGINAL_WORKOS_ENV.clientId === undefined) {
      delete process.env.WORKOS_CLIENT_ID;
    } else {
      process.env.WORKOS_CLIENT_ID = ORIGINAL_WORKOS_ENV.clientId;
    }
  });

  function app() {
    server = new HTTPServer();
    return (server as unknown as { app: unknown }).app;
  }

  it('301s apex /docs/* to the same path and query on the docs host', async () => {
    const res = await request(app())
      .get('/docs/reference/versioning?utm_source=x&a=b')
      .set('Host', 'adcontextprotocol.org');
    expect(res.status).toBe(301);
    expect(res.headers.location).toBe(`${DOCS_ORIGIN}/docs/reference/versioning?utm_source=x&a=b`);
  });

  it('redirects bare /docs, HEAD, and the www host too', async () => {
    const bare = await request(app()).get('/docs').set('Host', 'adcontextprotocol.org');
    expect(bare.status).toBe(301);
    expect(bare.headers.location).toBe(`${DOCS_ORIGIN}/docs`);

    const head = await request(app()).head('/docs/intro').set('Host', 'adcontextprotocol.org');
    expect(head.status).toBe(301);
    expect(head.headers.location).toBe(`${DOCS_ORIGIN}/docs/intro`);

    const www = await request(app()).get('/docs/intro').set('Host', 'www.adcontextprotocol.org');
    expect(www.status).toBe(301);
    expect(www.headers.location).toBe(`${DOCS_ORIGIN}/docs/intro`);
  });

  it('does not redirect paths that only start with "docs"', async () => {
    const res = await request(app()).get('/docsfoo').set('Host', 'adcontextprotocol.org');
    expect(res.headers.location ?? '').not.toContain(DOCS_ORIGIN);
  });

  it('keeps the target on the docs host for hostile paths', async () => {
    const res = await request(app()).get('/docs/..//evil.example/x').set('Host', 'adcontextprotocol.org');
    expect(res.status).toBe(301);
    expect(new URL(res.headers.location).origin).toBe(DOCS_ORIGIN);
  });

  it('leaves other hosts alone', async () => {
    for (const host of ['agenticadvertising.org', 'brandjson.org', 'trustjson.org']) {
      const res = await request(app()).get('/docs/reference/versioning').set('Host', host);
      expect(res.headers.location ?? '').not.toContain(DOCS_ORIGIN);
    }
  });
});
