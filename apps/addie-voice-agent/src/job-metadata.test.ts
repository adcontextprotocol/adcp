import { describe, expect, it } from 'vitest';
import { parseJobMetadata } from './job-metadata.js';

const VALID = {
  version: 1,
  voice_session: 'eyJ0In0.c2ln',
  conversation_id: 'addie-11111111-1111-4111-8111-111111111111',
  thread_id: '22222222-2222-4222-8222-222222222222',
  display_name: 'Ada Lovelace',
  greeting: 'Hi Ada!',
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

  it('falls back to a default greeting', () => {
    expect(parseJobMetadata(JSON.stringify({ ...VALID, greeting: ' ' }))?.greeting)
      .toBe("Hi, I'm Addie! How can I help you today?");
  });
});
