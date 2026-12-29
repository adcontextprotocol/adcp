import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    root: import.meta.dirname,
    include: ['src/**/*.test.ts'],
    environment: 'node',
    testTimeout: 15000,
    server: {
      deps: {
        // Transform the Google plugin so tests can mock its @google/genai
        // Live API client (see src/gemini-stt.test.ts).
        inline: ['@livekit/agents-plugin-google'],
      },
    },
  },
});
