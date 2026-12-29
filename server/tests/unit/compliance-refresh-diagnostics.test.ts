import { describe, expect, it } from 'vitest';
import { refreshAdmissionErrorDetails } from '../../src/services/compliance-refresh-diagnostics.js';
import { ComplianceRefreshAuthorizationError } from '../../src/services/compliance-refresh-authorization.js';

describe('refreshAdmissionErrorDetails', () => {
  it('keeps the identity of a database error without its row detail', () => {
    const error = Object.assign(new Error('new row violates check constraint'), {
      code: '23514',
      constraint: 'agent_compliance_refresh_authenticated_credential',
      table: 'agent_compliance_refresh_requests',
      routine: 'ExecConstraints',
      detail: 'Failing row contains (secret-row-values)',
    });

    const details = refreshAdmissionErrorDetails(error);

    expect(details).toEqual({
      error_name: 'Error',
      error_code: '23514',
      error_message: 'new row violates check constraint',
      pg_constraint: 'agent_compliance_refresh_authenticated_credential',
      pg_table: 'agent_compliance_refresh_requests',
      pg_routine: 'ExecConstraints',
    });
    expect(JSON.stringify(details)).not.toContain('secret-row-values');
  });

  it('surfaces the fault behind a folded authorization_unavailable error', () => {
    const cause = Object.assign(new Error('canceling statement due to lock timeout'), {
      code: '55P03',
      routine: 'ProcessInterrupts',
    });
    const error = new ComplianceRefreshAuthorizationError('authorization_unavailable', { cause });

    expect(refreshAdmissionErrorDetails(error)).toEqual({
      error_name: 'ComplianceRefreshAuthorizationError',
      error_code: 'authorization_unavailable',
      error_message: 'Refresh authorization is temporarily unavailable',
      pg_routine: 'ProcessInterrupts',
      cause_name: 'Error',
      cause_code: '55P03',
      cause_message: 'canceling statement due to lock timeout',
    });
  });

  it('bounds long messages and tolerates non-error values', () => {
    expect(refreshAdmissionErrorDetails(new Error('x'.repeat(2_000))).error_message).toHaveLength(500);
    expect(refreshAdmissionErrorDetails('plain failure')).toEqual({ error_message: 'plain failure' });
    expect(refreshAdmissionErrorDetails(undefined)).toEqual({});
  });
});
