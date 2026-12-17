# InterviewerAI

[![CI](https://github.com/liehhh/Hire-me/actions/workflows/ci.yml/badge.svg)](https://github.com/liehhh/Hire-me/actions/workflows/ci.yml)

**Live demo: https://main.d7m3rdqgkutlt.amplifyapp.com/**

Paste a job description (and optionally your resume, as text, PDF or DOCX). You
get an interview planned for that exact role and seniority, held by a
lip-synced 3D avatar, followed by a report based only on what you actually said.

## Features

- **Role-specific plan**: job profile, CV profile and an interview blueprint (duration, difficulty, topic weights).
- **Question bank with rubrics**: retrieval over `server/RAG` supplies reference questions and hidden answer criteria; nothing from the rubric reaches the browser.
- **Voice both ways**: Deepgram Aura speaks (server-side TTS, one sentence at a time); Deepgram Nova live transcription listens, with Web Speech / on-device Whisper fallbacks. Typing always works.
- **Low latency turns**: each live turn is a fast reply plus a background evaluation.
- **"Let me think" button**: pause without the interviewer cutting in; longer cut-off before an answer is considered finished.
- **Survives refresh and closing the tab**: planning and evaluation run in a background worker and are saved per browser; a mid-interview refresh resumes where it left off.
- **Large inputs handled**: long JDs/CVs are condensed before prompting.
- **Evidence-only report**: quotes, scores and placeholders are validated, so the report reflects what was said.
- **Cost guards**: daily caps on Gemini, TTS and STT usage plus a per-IP limit.

Stack: Next.js 16 / React 19 (static export on Amplify), Node 22 + Express locally,
AWS Lambda + DynamoDB + SSM in production, Gemini for reasoning, TalkingHead for the avatar.

```text
Next.js (React) ──HTTP──▶ Node/Express ──▶ Gemini (server-side only)
   │
   ├─ voice out: Deepgram Aura via /api/tts ──▶ TalkingHead avatar lip-sync
   └─ voice in:  Deepgram Nova via /api/stt/token
```

## Setup

### 1. Server

```bash
cd server
cp .env.example .env     # paste your GEMINI_API_KEY and set GEMINI_MODEL
npm install
npm run dev               # http://localhost:4001
```

`GEMINI_MODEL` must be a model your key can generate with. Older models such
as `gemini-2.5-flash` return 404 for newly created keys; the server sends one
1-token request at startup and exits with a clear message if the model is
unavailable (disable with `GEMINI_STARTUP_CHECK=false`). Get a key at
https://aistudio.google.com/apikey.

### 2. Client

```bash
cd client
npm install
npm run dev               # Next.js on http://localhost:5173
```

Voice input uses Deepgram live transcription (short-lived token from
`POST /api/stt/token`, enabled with `STT_ENABLED=true`, same Deepgram key), with the
Web Speech API (Chrome/Edge) and on-device Whisper as fallbacks; you can also type answers.

The interviewer's voice is Deepgram Aura, synthesized by the server through
`POST /api/tts` one sentence at a time and decoded in the browser, so it sounds
the same on every device and nothing is downloaded. (An on-device model was
tried first; its WASM/WebGPU runtime terminates the page on iOS Safari.) The
API key lives in SSM Parameter Store (`DeepgramApiKeyParameter` in
`template.yaml`) or, locally, in `DEEPGRAM_API_KEY`; `TTS_CHARS_PER_DAY` caps
what a deployment can spend. If the voice service is unavailable or its budget
is used up, the browser's built-in voice takes over so the interview continues.

### Tests

```bash
cd server && npm test      # Gemini client, flow rules, report validation
cd client && npm test      # Speech pipeline, conversation state machine
```

## API

| Route | Purpose |
| --- | --- |
| `POST /api/interview/analyze` | Job profile, CV profile, interview blueprint (2–3 Gemini calls) |
| `POST /api/interview/start` | Opening line + first question (1 call, idempotent) |
| `POST /api/interview/respond` | Evaluate the final answer + next question (1 call, idempotent per answer) |
| `POST /api/interview/finish` | Validated report (1 call; never regenerated without `retry: true`) |

Request/response types live in `shared/interviewTypes.ts` and are used by both
packages.

## Saved interviews and the background worker

"Plan my interview" and the end-of-interview report no longer run inside the page's request. Both are
saved in DynamoDB against an anonymous cookie, published as `interview.plan` / `interview.evaluate` jobs
to the hosted broker (see `interviewer-api.md`), and processed by a scheduled worker Lambda. Closing the
tab loses nothing: the page asks the server for this browser's latest interview and continues from its state
(pending, ready, or failed with Retry). `npm run dev` serves `/api/interview*` through the same handler as the Lambda,
with in-memory storage and an in-process broker and worker unless `TABLE_NAME` / `INTERVIEWER_BROKER_URL` + both tokens
are set. `npm run smoke:broker` (in `server/`) runs one synthetic interview against the real broker.

| Route | Purpose |
| --- | --- |
| `POST /api/interviews` | Save the setup + a pending plan job, publish it |
| `GET /api/interviews/current`, `GET /api/interviews/:id` | Saved state (owner cookie required) |
| `POST /api/interviews/:id/finish` | Save the transcript + a pending evaluation job, publish it |
| `POST /api/interviews/:id/retry` | New attempt (new stable jobId) after a failure |

Ownership is the cookie alone (`__Host-iai_anon`, random, HttpOnly, Secure; only its SHA-256 is stored). The
interview and session ids are never enough: another browser gets 404 on the saved-interview routes and on the
live-interview routes of a saved session.

Where the values go (secrets as SSM SecureString parameters, like the Gemini key; nothing in the frontend):

| Value | API function | Worker function |
| --- | --- | --- |
| `BrokerUrl` (template parameter → `INTERVIEWER_BROKER_URL`) | yes | yes |
| `BrokerProducerTokenParameter` (SSM → `INTERVIEWER_PRODUCER_TOKEN`) | yes | yes (re-publishes from the outbox) |
| `BrokerWorkerTokenParameter` (SSM → `INTERVIEWER_WORKER_TOKEN`) | **no** | yes |
| `CookieSameSite`, `ClientOrigin` | yes | no |

The broker's `INTERVIEWER_LEASE_SECONDS` must stay above the worker's 300 s timeout (its default, 900, does).

The page (`amplifyapp.com`) and the Function URL (`lambda-url…on.aws`) are different sites, so the cookie is
`SameSite=None; Secure; Partitioned` and the Function URL allows credentials for `ClientOrigin`. Safari and some
privacy modes block such third-party cookies; for those, serve the API from the page's own site (a custom domain,
or an Amplify rewrite of `/api/*` to the Function URL), point `NEXT_PUBLIC_SERVER_URL` at it and set
`CookieSameSite=Lax`.

## Project layout

```
shared/interviewTypes.ts        API contract (types only)
server/src/
  server.ts                     Express app, startup model check
  config.ts                     Env + hard limits (LIMITS)
  routes/interview.ts           Routes + error mapping
  interview/
    interviewService.ts         analyze / start / respond / finish orchestration
    flow.ts                     Pacing rules, follow-up caps, evidence ledger
    blueprint.ts                Duration/difficulty/weight normalisation
    report.ts                   Report validation pass (quotes, scores, placeholders)
    session.ts                  In-memory session store with TTL
    inputSchemas.ts             Request validation (Zod)
    condense.ts                 Shrinks oversized JD/CV text before prompting
  knowledge/                    Question bank retrieval + answer rubrics (server/RAG)
  jobs/                         Saved interviews, broker client, background worker
  lambda/                       Lambda handler/app (API, TTS, STT, worker)
  services/
    rateLimiter.ts              Global Gemini budget + per-IP HTTP limit
    gemini/                     Client, prompts, Zod schemas, error mapping
client/src/
  App.tsx                       setup → plan → call → report
  api/interviewApi.ts           Typed backend client
  components/                   SetupForm, InterviewPrep, CallRoom, FeedbackDashboard
  features/tts/                 Speech (cloud client, playback, visemes)
  features/conversation/        Conversation state machine and hook
  hooks/                        Voice input (Deepgram, Web Speech, Whisper)
  features/avatar/              Avatar lip-sync adapter
```

## Before pushing to GitHub

`server/.env` is git-ignored. Check `git status` before committing and never
put a real API key in `.env.example`.

## Deploying to AWS (Amplify + Lambda + DynamoDB)

```
Browser ─▶ Amplify Hosting (Next.js client)
   │
   └─HTTPS─▶ Lambda Function URL ─▶ Gemini
                  ├─▶ DynamoDB   (sessions + rate-limit counters, TTL)
                  └─▶ SSM Parameter Store (Gemini API key)
```

Locally nothing changes (Express server + in-memory sessions). In AWS each
request runs on whichever Lambda instance is free, so `server/src/lambda/app.ts`
loads the session from DynamoDB, runs the same `InterviewService`, and saves it
back (optimistic locking, items expire via TTL). The Function URL has no
30-second cap, so the ~1 minute report in `/finish` works as-is.

**One-time setup** (needs the AWS CLI and SAM CLI, signed in to your account):

```bash
# 1. Budget alert first: AWS console > Billing > Budgets > e.g. $5/month.

# 2. Store the Gemini key (SecureString on the default key is free).
aws ssm put-parameter --name /interviewerai/gemini-api-key --type SecureString --value "<your key>"

# 3. Build and deploy the backend.
cd server && npm run build:lambda && cd ..
sam deploy --guided        # accept defaults; note the ApiUrl output
```

Production deployment of this project: https://main.d7m3rdqgkutlt.amplifyapp.com/

Then in the Amplify console: *Host web app* > connect this repo > Amplify
detects `amplify.yml` (app root `client`, static export, Node 22). Add the environment variable
`NEXT_PUBLIC_SERVER_URL` = the `ApiUrl` output **without the trailing slash**,
and deploy. Finally re-run `sam deploy` with `ClientOrigin` set to your Amplify
URL (e.g. `https://main.abc123.amplifyapp.com`) so the browser is allowed to call the API.

Cost guards: `GeminiCallsPerDay` (default 300) caps the whole deployment's
Gemini usage per day, `TtsCharsPerDay` and `SttSessionsPerDay` cap voice usage,
the per-IP limit still applies, and DynamoDB runs on 5/5
provisioned capacity, which is inside the always-free tier.
