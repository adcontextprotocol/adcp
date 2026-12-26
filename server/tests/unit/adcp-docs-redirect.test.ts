import { describe, it, expect } from 'vitest';
import { ADCP_DOCS_ORIGIN, adcpDocsRedirectLocation } from '../../src/adcp-docs-redirect.js';

describe('adcpDocsRedirectLocation', () => {
  it('maps /docs/* onto the docs host, keeping path and query, and bare /docs onto its home', () => {
    expect(adcpDocsRedirectLocation('GET', '/docs')).toBe(`${ADCP_DOCS_ORIGIN}/`);
    expect(adcpDocsRedirectLocation('GET', '/docs/')).toBe(`${ADCP_DOCS_ORIGIN}/`);
    expect(adcpDocsRedirectLocation('GET', '/docs/reference/versioning')).toBe(
      `${ADCP_DOCS_ORIGIN}/docs/reference/versioning`,
    );
    expect(adcpDocsRedirectLocation('GET', '/docs/media-buy/task-reference/get_products?x=1&y=two')).toBe(
      `${ADCP_DOCS_ORIGIN}/docs/media-buy/task-reference/get_products?x=1&y=two`,
    );
    expect(adcpDocsRedirectLocation('GET', '/docs?q=1')).toBe(`${ADCP_DOCS_ORIGIN}/?q=1`);
    expect(adcpDocsRedirectLocation('HEAD', '/docs/intro')).toBe(`${ADCP_DOCS_ORIGIN}/docs/intro`);
  });

  it('ignores paths that only start with "docs"', () => {
    expect(adcpDocsRedirectLocation('GET', '/docsfoo')).toBeNull();
    expect(adcpDocsRedirectLocation('GET', '/docs-old/x')).toBeNull();
    expect(adcpDocsRedirectLocation('GET', '/docs.json')).toBeNull();
    expect(adcpDocsRedirectLocation('GET', '/docs@evil.example')).toBeNull();
    expect(adcpDocsRedirectLocation('GET', '/api/docs/x')).toBeNull();
    expect(adcpDocsRedirectLocation('GET', '/')).toBeNull();
    expect(adcpDocsRedirectLocation('GET', '/?next=/docs/x')).toBeNull();
  });

  it('only redirects reads', () => {
    expect(adcpDocsRedirectLocation('POST', '/docs/x')).toBeNull();
    expect(adcpDocsRedirectLocation('PUT', '/docs')).toBeNull();
  });

  it('never leaves the docs origin', () => {
    const hostile = [
      '/docs/..//evil.example/x',
      '/docs/\\evil.example',
      '/docs//evil.example',
      '/docs/%2F%2Fevil.example',
      '/docs/?u=https://evil.example',
    ];
    for (const url of hostile) {
      const location = adcpDocsRedirectLocation('GET', url);
      expect(location).not.toBeNull();
      expect(new URL(location as string).origin).toBe(ADCP_DOCS_ORIGIN);
    }
  });
});
