import { describe, expect, it } from 'vitest';
import {
  pickVoiceFiller,
  shouldSendVoiceFiller,
  VOICE_FILLERS,
} from '../../../src/addie/voice-filler.js';
import { createVoiceTurnTimer } from '../../../src/addie/voice-turn-timing.js';

describe('voice filler selection', () => {
  it.each([
    'What is AdCP?',
    'Why?',
    'how does it work',
    'Tell me more',
    'Can you check my invoice',
    'I run a publisher network',
    'No, I meant the media buy flow',
    'Explain signals',
  ])('fills a substantive turn: %j', (spoken) => {
    expect(shouldSendVoiceFiller(spoken)).toBe(true);
  });

  it.each([
    '',
    '   ',
    'Yes',
    'yes.',
    'Thanks!',
    'Thank you',
    'Okay, thanks so much!',
    'Got it',
    'Sounds good',
    'Mm-hmm',
    'Cool, that makes sense',
    'Bye!',
    'Hello Addie',
  ])('does not fill a short acknowledgement: %j', (spoken) => {
    expect(shouldSendVoiceFiller(spoken)).toBe(false);
  });

  it('picks only from the neutral filler list', () => {
    expect(pickVoiceFiller(() => 0)).toBe(VOICE_FILLERS[0]);
    expect(pickVoiceFiller(() => 0.9999)).toBe(VOICE_FILLERS[VOICE_FILLERS.length - 1]);
    for (let i = 0; i < 50; i++) expect(VOICE_FILLERS).toContain(pickVoiceFiller());
  });
});

describe('voice turn timing', () => {
  it('records each marker once, as an offset from the start, plus the total', () => {
    let now = 1_000;
    const timer = createVoiceTurnTimer(() => now);

    now = 1_012;
    expect(timer.mark('auth')).toBe(12);
    now = 1_200;
    expect(timer.mark('first_token')).toBe(200);
    now = 1_300;
    // A marker inside a loop keeps its first offset.
    expect(timer.mark('first_token')).toBe(200);
    expect(timer.get('router')).toBeUndefined();
    now = 1_450;

    expect(timer.fields()).toEqual({ auth_ms: 12, first_token_ms: 200, total_ms: 450 });
  });

  it('accepts markers added by later callers', () => {
    let now = 0;
    const timer = createVoiceTurnTimer(() => now);
    now = 640.4;
    timer.mark('first_sentence');
    expect(timer.fields()).toMatchObject({ first_sentence_ms: 640 });
  });
});
