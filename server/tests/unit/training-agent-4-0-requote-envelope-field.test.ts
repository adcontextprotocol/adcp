import { describe, expect, it } from 'vitest';
import { requoteDetailsForServedRelease } from '../../src/training-agent/task-handlers.js';

// #9463: 4.0 removes the single-string REQUOTE_REQUIRED envelope_field
// (#8477). A 4.x caller gets a one-item array; a 3.x caller, or one with no
// served version, gets exactly what 3.x always sent.
describe('REQUOTE_REQUIRED envelope_field at the served release', () => {
  const rejection = () => ({
    errors: [
      { code: 'REQUOTE_REQUIRED', details: { envelope_field: 'total_budget.amount', accepted_maximum: 1000 } },
      { code: 'INVALID_REQUEST', details: { envelope_field: 'untouched' } },
    ],
  });

  it('keeps the string for 3.x and for no served version', () => {
    for (const version of ['3.2', '3.3', undefined]) {
      expect(requoteDetailsForServedRelease(rejection(), version).errors[0].details.envelope_field).toBe('total_budget.amount');
    }
  });

  it('sends a one-item array from 4.0, and only on REQUOTE_REQUIRED', () => {
    for (const version of ['4.0', '4.0-beta.1']) {
      const result = requoteDetailsForServedRelease(rejection(), version);
      expect(result.errors[0].details).toEqual({ envelope_field: ['total_budget.amount'], accepted_maximum: 1000 });
      expect(result.errors[1].details.envelope_field).toBe('untouched');
    }
  });

  it('leaves an array and a success result alone', () => {
    const arrayForm = { errors: [{ code: 'REQUOTE_REQUIRED', details: { envelope_field: ['packages[0].budget'] } }] };
    expect(requoteDetailsForServedRelease(arrayForm, '4.0').errors[0].details.envelope_field).toEqual(['packages[0].budget']);
    const success = { media_buy_id: 'mb_1' };
    expect(requoteDetailsForServedRelease(success, '4.0')).toBe(success);
  });
});
