# Addie LiveKit voice worker (experimental)

A [LiveKit Agents](https://docs.livekit.io/agents/) worker that gives Addie a
voice and a Tavus face on the `/video/lab` page, as an alternative to the
Tavus-hosted pipeline. Admin-only, and inert until LiveKit credentials exist.

```
browser (/video/lab, LiveKit mode)
   │  participant token from POST /api/addie/video/lab/livekit/session
   ▼
LiveKit room ◄── worker (this package), explicitly dispatched as "addie-voice"
                   Silero VAD + LiveKit end-of-turn model (bundled, no ONNX runtime)
                   STT (LiveKit Inference by default)
                   LLM = POST /api/addie/v1/chat/completions  (Addie's own brain)
                   TTS (LiveKit Inference by default)
                   Tavus avatar (echo-mode pal) publishes Addie's video + audio
```

Addie's brain stays on the main server. The worker calls the same
OpenAI-compatible endpoint Tavus calls, with `Authorization: Bearer
$LIVEKIT_LLM_SECRET` and the per-session `[conductor:voice_session=…]`
capability that the server put in the dispatch metadata. Auth, cost caps,
transcripts, tool routing and sentence streaming all apply unchanged.

This is a separate npm package on purpose: `@livekit/agents` and its plugins
pull in native inference binaries, sharp and model weights (about 500 MB).
They are not installed with the main app.

## Environment

Worker (this package):

| Variable | Required | Notes |
| --- | --- | --- |
| `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | yes | LiveKit Cloud project. Without all three the worker logs "inert" and exits 0. |
| `ADDIE_API_BASE_URL` | yes | Site origin, e.g. `https://agenticadvertising.org` (`http://localhost:3000` locally). |
| `LIVEKIT_LLM_SECRET` | yes | ≥ 32 chars. Same value on the main server. Must differ from `TAVUS_LLM_SECRET`. |
| `TAVUS_API_KEY` | for the avatar | Tavus API key. |
| `ADDIE_LIVEKIT_TAVUS_PAL_ID` | for the avatar | An **echo-mode** Tavus pal with LiveKit transport. Never the production `TAVUS_PERSONA_ID`. |
| `ADDIE_LIVEKIT_TAVUS_FACE_ID` | no | Tavus face (replica) id; the pal's default face otherwise. |
| `ADDIE_LIVEKIT_AVATAR` | no | `tavus` (default) or `none` (voice only). |
| `ADDIE_LIVEKIT_STT` / `_STT_MODEL` | no | `livekit` (default, `deepgram/nova-3` via LiveKit Inference), `gemini` (default model `gemini-transcribe-live-1`), `deepgram`, `openai`. |
| `ADDIE_LIVEKIT_STT_LANGUAGE` | no | BCP-47 default for STT (e.g. `en-US`); `en` if unset. A language picked in the lab wins. |
| `ADDIE_LIVEKIT_STT_VOCABULARY` | no | Extra comma-separated terms added to `src/vocabulary.ts` (Gemini custom vocabulary / keyterms; 1,000-term limit). |
| `GEMINI_API_KEY` | for `gemini` STT | Gemini API key (same variable name the main server uses). Read only by the worker. |
| `ADDIE_LIVEKIT_TTS` / `_TTS_MODEL` / `_TTS_VOICE` | no | `livekit` (default, `cartesia/sonic-3`), `cartesia`, `elevenlabs`, `openai`. |
| `ADDIE_LIVEKIT_TURN_DETECTOR` | no | `audio` (default, LiveKit's audio end-of-turn model) or `vad` (silence only). |
| `ADDIE_LIVEKIT_AGENT_NAME` | no | Default `addie-voice`; must match the server. |
| `DEEPGRAM_API_KEY`, `OPENAI_API_KEY`, `CARTESIA_API_KEY`, `ELEVEN_API_KEY` | per provider | Only for the non-`livekit` providers. |

Main server: `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`,
`LIVEKIT_LLM_SECRET`, optional `ADDIE_LIVEKIT_AGENT_NAME`, and for streaming
`LIVEKIT_EGRESS_RTMP_URL` / `LIVEKIT_EGRESS_STREAM_KEY` (or per request; the
configured key is only ever sent to the configured URL, and only the admin who
started a call can stream or stop streaming it).
`TAVUS_LLM_SECRET` must also be set: it signs the voice-session capability.

## Run on this machine against production (rehearsal)

Production must already have `LIVEKIT_URL`, `LIVEKIT_API_KEY`,
`LIVEKIT_API_SECRET` and `LIVEKIT_LLM_SECRET` set, and the worker must use
the same LiveKit project and the same `LIVEKIT_LLM_SECRET`.

1. `~/.config/addie/livekit.env` (mode 600): `LIVEKIT_URL`, `LIVEKIT_API_KEY`,
   `LIVEKIT_API_SECRET`.
2. `~/.config/addie/livekit-worker.env` (mode 600):
   ```bash
   ADDIE_API_BASE_URL=https://agenticadvertising.org
   LIVEKIT_LLM_SECRET=…            # same value as production
   TAVUS_API_KEY=…
   ADDIE_LIVEKIT_TAVUS_PAL_ID=…    # echo-mode pal, LiveKit transport
   ADDIE_LIVEKIT_TAVUS_FACE_ID=…
   # Optional STT comparison:
   # ADDIE_LIVEKIT_STT=gemini
   # GEMINI_API_KEY=…
   ```
3. From the repo root: `npm run voice-agent:local` (installs on first run,
   builds, then `node dist/livekit-worker.js start`). It refuses env files
   that are not mode 600 and loads them into its own process only.
4. Open `https://agenticadvertising.org/video/lab` as an admin, pick
   **LiveKit pipeline** and start the call. Stop the worker with Ctrl-C.

The worker registers as `addie-voice` (production's default). If another
worker with that name is also running (e.g. a Fly deploy), LiveKit spreads
jobs across both; stop one, or give this one and production a different
`ADDIE_LIVEKIT_AGENT_NAME`.

## Run locally against LiveKit Cloud

```bash
cd apps/addie-voice-agent
npm ci
export LIVEKIT_URL=wss://<project>.livekit.cloud LIVEKIT_API_KEY=… LIVEKIT_API_SECRET=…
export ADDIE_API_BASE_URL=http://localhost:3000 LIVEKIT_LLM_SECRET=…
export TAVUS_API_KEY=… ADDIE_LIVEKIT_TAVUS_PAL_ID=…   # or ADDIE_LIVEKIT_AVATAR=none
npm run dev
```

Run the main app with the same `LIVEKIT_*` and `LIVEKIT_LLM_SECRET`, sign in
as an admin, open `/video/lab`, pick **LiveKit pipeline**, test devices and
start the call. LiveKit Cloud must reach `ADDIE_API_BASE_URL`, so for a
local server either run the worker on the same machine (as above) or use a
tunnel.

The worker ends the call (deletes the room) when the session's
`max_duration_sec` runs out or when Addie's endpoint reports the capability
revoked or expired; the Tavus conversation also gets `max_call_duration`.

Each answered turn logs `addie voice turn timing` with
`eos_to_stt_final_ms`, `eos_to_turn_end_ms`, `eos_to_first_token_ms`,
`eos_to_first_audio_ms` and `total_ms` (end of user speech to Addie's avatar
starting to speak).

## Comparing speech-to-text at the rehearsal

`livekit` (Deepgram Nova-3 via LiveKit Inference) stays the default. To
compare, restart the worker with `ADDIE_LIVEKIT_STT=gemini` (Gemini
Transcribe Live 1 over the Gemini Live API, with the AdCP vocabulary) and
repeat the same script of questions. Compare the `eos_to_stt_final_ms` and
`total_ms` timing lines and how often AdCP terms come out right. The Gemini
Live API has no `store` flag; nothing is set beyond the API key.

## Checks

```bash
npm run typecheck
npm test
```
