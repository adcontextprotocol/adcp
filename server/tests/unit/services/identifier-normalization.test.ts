import { describe, it, expect } from 'vitest';
import { normalizeIdentifier } from '../../../src/services/identifier-normalization.js';

describe('normalizeIdentifier: aggregator_channel_id', () => {
  it('lowercases the platform slug and keeps the channel ID as issued', () => {
    expect(normalizeIdentifier('aggregator_channel_id', ' Apple_News:TAbCdEf123 ')).toEqual({
      type: 'aggregator_channel_id',
      value: 'apple_news:TAbCdEf123',
      modified: true,
      reason: 'normalized',
    });
  });

  it('leaves an already canonical value unmodified', () => {
    expect(normalizeIdentifier('aggregator_channel_id', 'smartnews:Ch-42')).toMatchObject({
      value: 'smartnews:Ch-42',
      modified: false,
    });
  });

  it('keeps colons inside the channel ID', () => {
    expect(normalizeIdentifier('aggregator_channel_id', 'MSN_Start:Pub:Ab1').value).toBe('msn_start:Pub:Ab1');
  });

  it('trims a value without a platform prefix rather than guessing one', () => {
    expect(normalizeIdentifier('aggregator_channel_id', ' TAbCdEf123 ').value).toBe('TAbCdEf123');
  });
});
