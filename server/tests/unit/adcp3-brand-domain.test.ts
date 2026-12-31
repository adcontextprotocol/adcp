import { describe, it, expect } from 'vitest';
import { validateProtocolSchema } from '../../src/services/protocol-schema-validator.js';
import { validateBrandJsonSchema } from '../../src/services/brand-json-schema-validator.js';
import { validateProductDiscoverySourceInput } from '../../src/training-agent/source-schema.js';

describe('3.x single-label brand domains stay accepted where no 4.0 release was asked for (#7443)', () => {
  it.each(['list-products-request', 'request-proposals-request'])('accepts one on %s', (fileName) => {
    const request = {
      ...(fileName === 'request-proposals-request' && {
        idempotency_key: 'adcp3-brand-domain-0001',
        brief: 'display',
      }),
      brand: { domain: 'acme' },
    };
    expect(validateProductDiscoverySourceInput(fileName, request)).toBeUndefined();
    expect(validateProductDiscoverySourceInput(fileName, { ...request, brand: { domain: 'Not A Domain' } }))
      .toMatchObject({ field: 'brand.domain' });
  });

  it('accepts one in a fetched brand.json relying party', () => {
    const document = {
      id: 'acme',
      names: [{ en: 'Acme' }],
      identity_relying_parties: [{ issuer: { domain: 'acme' }, relying_party_id: 'rp_1' }],
    };
    expect(validateBrandJsonSchema(document).errors).toEqual([]);
  });

  it('keeps the 4.0 rule for every other caller of the source schema', async () => {
    const strict = await validateProtocolSchema('/schemas/core/brand-ref.json', { domain: 'acme' });
    expect(strict.valid).toBe(false);
    const relaxed = await validateProtocolSchema(
      '/schemas/core/brand-ref.json',
      { domain: 'acme' },
      { adcp3BrandDomain: true },
    );
    expect(relaxed.valid).toBe(true);
  });
});
