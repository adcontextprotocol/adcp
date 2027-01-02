import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  post: vi.fn(),
  isAxiosError: vi.fn(),
}));

vi.hoisted(() => {
  process.env.CERTIFIER_API_TOKEN = 'certifier_test_token';
});

vi.mock('axios', () => ({
  default: { create: mocks.create, isAxiosError: mocks.isAxiosError },
}));

import {
  createCredentialDraft,
  isDefinitiveCertifierNonDelivery,
  searchCredentialsByRecipientEmail,
} from '../../src/services/certifier-client.js';

const SEARCH_PAGE_SIZE = 100;
const SEARCH_PAGE_BOUND = 5;

describe('Certifier client timeout', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.create.mockReturnValue({ post: mocks.post });
    mocks.isAxiosError.mockImplementation((error: unknown) =>
      typeof error === 'object' && error !== null && 'isAxiosError' in error);
    mocks.post.mockResolvedValue({
      data: {
        id: 'cert_draft',
        publicId: 'public_draft',
        groupId: 'group_test',
        status: 'draft',
        recipient: { name: 'Test Learner', email: 'learner@test.example' },
      },
    });
  });

  it('bounds external calls while a credential recovery lock is held', async () => {
    await createCredentialDraft({
      groupId: 'group_test',
      recipient: { name: 'Test Learner', email: 'learner@test.example' },
    });

    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ timeout: 15_000 }));
  });

  it('only treats 4xx and pre-dispatch connection failures as definitive non-delivery', () => {
    expect(isDefinitiveCertifierNonDelivery({
      isAxiosError: true,
      response: { status: 400 },
    })).toBe(true);
    expect(isDefinitiveCertifierNonDelivery({
      isAxiosError: true,
      response: { status: 503 },
    })).toBe(false);
    expect(isDefinitiveCertifierNonDelivery({
      isAxiosError: true,
      code: 'ECONNREFUSED',
    })).toBe(true);
    expect(isDefinitiveCertifierNonDelivery({
      isAxiosError: true,
      code: 'ECONNABORTED',
    })).toBe(false);
    expect(isDefinitiveCertifierNonDelivery({
      isAxiosError: true,
      code: 'ECONNRESET',
    })).toBe(false);
  });
});

describe('Certifier credential search', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.create.mockReturnValue({ post: mocks.post });
  });

  it('filters by exact recipient email and follows the pagination cursor', async () => {
    mocks.post
      .mockResolvedValueOnce({ data: { data: [{ id: 'cert_a' }], pagination: { next: 'cursor_2' } } })
      .mockResolvedValueOnce({ data: { data: [{ id: 'cert_b' }], pagination: { next: null } } });

    const found = await searchCredentialsByRecipientEmail('learner@test.example');

    expect(found.map((c) => c.id)).toEqual(['cert_a', 'cert_b']);
    expect(mocks.post).toHaveBeenNthCalledWith(1, '/credentials/search', {
      filter: { recipient: { email: { equals: 'learner@test.example' } } },
      limit: SEARCH_PAGE_SIZE,
    });
    expect(mocks.post).toHaveBeenNthCalledWith(2, '/credentials/search', expect.objectContaining({
      cursor: 'cursor_2',
    }));
  });

  it('throws on an unexpected response shape instead of reporting no match', async () => {
    mocks.post.mockResolvedValue({ data: { credentials: [] } });

    await expect(searchCredentialsByRecipientEmail('learner@test.example'))
      .rejects.toThrow('unexpected response shape');
  });

  it('refuses a partial scan when the page bound is exceeded', async () => {
    mocks.post.mockResolvedValue({ data: { data: [], pagination: { next: 'more' } } });

    await expect(searchCredentialsByRecipientEmail('learner@test.example'))
      .rejects.toThrow('page bound');
    expect(mocks.post).toHaveBeenCalledTimes(SEARCH_PAGE_BOUND);
  });
});
