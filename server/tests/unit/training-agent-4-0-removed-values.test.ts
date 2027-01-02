import { describe, expect, it } from 'vitest';
import { colorsForServedRelease } from '../../src/training-agent/brand-handlers.js';
import { passingVerdict } from '../../src/training-agent/content-standards-handlers.js';

// #9463: 4.0 removes `pass` (#8791) and the single-string brand color form
// (#8477). A 4.x caller gets the replacement; a 3.x caller, or one with no
// served version, gets exactly what 3.x always sent.
describe('values 4.0 removes, at the served release', () => {
  it('keeps pass for 3.x and sends passed from 4.0', () => {
    expect(passingVerdict('3.2')).toBe('pass');
    expect(passingVerdict('3.3')).toBe('pass');
    expect(passingVerdict(undefined)).toBe('pass');
    expect(passingVerdict('4.0')).toBe('passed');
    expect(passingVerdict('4.0-beta.1')).toBe('passed');
  });

  it('keeps single-string colors for 3.x and sends one-item arrays from 4.0', () => {
    const colors = { primary: '#FF6600', accent: ['#FBA007', '#1A1A2E'] };
    expect(colorsForServedRelease(colors, '3.3')).toBe(colors);
    expect(colorsForServedRelease(colors, undefined)).toBe(colors);
    expect(colorsForServedRelease(colors, '4.0')).toEqual({ primary: ['#FF6600'], accent: ['#FBA007', '#1A1A2E'] });
    expect(colorsForServedRelease(undefined, '4.0')).toBeUndefined();
  });
});
