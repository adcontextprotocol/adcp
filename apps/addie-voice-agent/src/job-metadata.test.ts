import { describe, expect, it } from 'vitest';
import { parseJobMetadata } from './job-metadata.js';

const VALID = {
  version: 1,
  voice_session: 'eyJ0In0.c2ln',
  conversation_id: 'addie-11111111-1111-4111-8111-111111111111',
  thread_id: '22222222-2222-4222-8222-222222222222',
  display_name: 'Ada Lovelace',
  greeting: 'Hi Ada!',
  max_duration_sec: 900,
  language: 'spanish',
};

describe('parseJobMetadata', () => {
  it('reads the dispatch metadata the server writes', () => {
    expect(parseJobMetadata(JSON.stringify(VALID))).toEqual({
      voiceSession: VALID.voice_session,
      conversationId: VALID.conversation_id,
      threadId: VALID.thread_id,
      displayName: 'Ada Lovelace',
      greeting: 'Hi Ada!',
      maxDurationSec: 900,
      sessionMode: 'member',
      language: 'spanish',
    });
  });

  it('rejects missing, malformed or unversioned metadata', () => {
    expect(parseJobMetadata(undefined)).toBeNull();
    expect(parseJobMetadata('not json')).toBeNull();
    expect(parseJobMetadata(JSON.stringify({ ...VALID, version: 2 }))).toBeNull();
    expect(parseJobMetadata(JSON.stringify({ ...VALID, voice_session: 'has spaces]' }))).toBeNull();
    expect(parseJobMetadata(JSON.stringify({ ...VALID, conversation_id: 'some-other-room' }))).toBeNull();
  });

  it('clamps the session lifetime and defaults it when absent', () => {
    expect(parseJobMetadata(JSON.stringify({ ...VALID, max_duration_sec: 999_999 }))?.maxDurationSec).toBe(7200);
    expect(parseJobMetadata(JSON.stringify({ ...VALID, max_duration_sec: 5 }))?.maxDurationSec).toBe(60);
    const { max_duration_sec: _omit, ...withoutDuration } = VALID;
    expect(parseJobMetadata(JSON.stringify(withoutDuration))?.maxDurationSec).toBe(1500);
  });

  it('reads an event session mode and treats anything else as member', () => {
    expect(parseJobMetadata(JSON.stringify({ ...VALID, session_mode: 'event' }))?.sessionMode).toBe('event');
    expect(parseJobMetadata(JSON.stringify({ ...VALID, session_mode: 'admin' }))?.sessionMode).toBe('member');
  });

  it('falls back to a default greeting', () => {
    expect(parseJobMetadata(JSON.stringify({ ...VALID, greeting: ' ' }))?.greeting)
      .toBe("Hi, I'm Addie! How can I help you today?");
  });
});
