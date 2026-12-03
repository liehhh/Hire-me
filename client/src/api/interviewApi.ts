import type {
  AnalyzeRequest,
  AnalyzeResponse,
  ApiErrorBody,
  ApiErrorCode,
  EvaluateRequest,
  EvaluateResponse,
  FinishRequest,
  FinishResponse,
  InterviewEnvelope,
  TranscriptTurn,
  SttTokenResponse,
  RespondRequest,
  RespondResponse,
  StartRequest,
  StartResponse,
  TtsRequest,
  TtsResponse,
} from "../types";

// Thin typed client for the InterviewerAI backend. The browser only ever
// talks to our server; Gemini and its API key stay server-side.

// Empty or "/" means same-origin: the host proxies /api/* to the backend (see README). A trailing slash is tolerated.
const SERVER_URL = (process.env.NEXT_PUBLIC_SERVER_URL ?? "http://localhost:4001").replace(/\/+$/, "");

export type ClientErrorCode = ApiErrorCode | "NETWORK";

export class ApiRequestError extends Error {
  constructor(
    readonly code: ClientErrorCode,
    message: string,
    readonly retryable: boolean,
    readonly retryAfterSeconds?: number
  ) {
    super(message);
    this.name = "ApiRequestError";
  }
}

export const isCancelled = (err: unknown) => err instanceof ApiRequestError && err.code === "CANCELLED";

async function requestJson<T>(method: "GET" | "POST", route: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${SERVER_URL}${route}`, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
      // The anonymous-session cookie identifies this browser to the saved-interview endpoints.
      credentials: "include",
    });
  } catch (err) {
    if (signal?.aborted) throw new ApiRequestError("CANCELLED", "Request cancelled.", false);
    throw new ApiRequestError(
      "NETWORK",
      "Can't reach the interview server. Check that it is running, then retry.",
      true
    );
  }

  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as ApiErrorBody | null;
    if (data?.error) {
      throw new ApiRequestError(data.error.code, data.error.message, data.error.retryable, data.error.retryAfterSeconds);
    }
    throw new ApiRequestError("INTERNAL_ERROR", `Server responded ${res.status}.`, res.status >= 500);
  }
  return (await res.json()) as T;
}

const postTo = <T>(route: string, body: unknown, signal?: AbortSignal) => requestJson<T>("POST", route, body, signal);

const post = <T>(path: string, body: unknown, signal?: AbortSignal) =>
  postTo<T>(`/api/interview/${path}`, body, signal);

export const interviewApi = {
  analyze: (body: AnalyzeRequest, signal?: AbortSignal) => post<AnalyzeResponse>("analyze", body, signal),
  start: (body: StartRequest, signal?: AbortSignal) => post<StartResponse>("start", body, signal),
  respond: (body: RespondRequest, signal?: AbortSignal) => post<RespondResponse>("respond", body, signal),
  /** Scores an answer already submitted via respond(). Fire-and-forget: nothing the candidate waits on. */
  evaluate: (body: EvaluateRequest, signal?: AbortSignal) => post<EvaluateResponse>("evaluate", body, signal),
  finish: (body: FinishRequest, signal?: AbortSignal) => post<FinishResponse>("finish", body, signal),
  // Saved interviews: planning and the report are prepared in the background and tied to this browser's cookie.
  /** Saves the full setup and a pending planning job; resolves once it is durably saved. */
  createInterview: (body: AnalyzeRequest, signal?: AbortSignal) =>
    requestJson<InterviewEnvelope>("POST", "/api/interviews", body, signal),
  /** This browser's most recent saved interview, or `{ interview: null }`. */
  currentInterview: (signal?: AbortSignal) => requestJson<InterviewEnvelope>("GET", "/api/interviews/current", undefined, signal),
  getInterview: (id: string, signal?: AbortSignal) =>
    requestJson<InterviewEnvelope>("GET", `/api/interviews/${encodeURIComponent(id)}`, undefined, signal),
  /** Saves the transcript and a pending evaluation job; resolves once durably saved. */
  finishInterview: (id: string, transcript: TranscriptTurn[], signal?: AbortSignal) =>
    requestJson<InterviewEnvelope>("POST", `/api/interviews/${encodeURIComponent(id)}/finish`, { transcript }, signal),
  /** "Start again": stops this interview being the one a refresh resumes. Idempotent; the saved report is kept. */
  resetInterview: (id: string, signal?: AbortSignal) =>
    requestJson<InterviewEnvelope>("POST", `/api/interviews/${encodeURIComponent(id)}/reset`, {}, signal),
  /** "Edit inputs": makes a refresh reopen the populated setup form. Idempotent; returns the server's current interview. */
  editInterview: (id: string, signal?: AbortSignal) =>
    requestJson<InterviewEnvelope>("POST", `/api/interviews/${encodeURIComponent(id)}/edit`, {}, signal),
  retryInterview: (id: string, job: "plan" | "evaluation", signal?: AbortSignal) =>
    requestJson<InterviewEnvelope>("POST", `/api/interviews/${encodeURIComponent(id)}/retry`, { job }, signal),
  /** Voice input: a short-lived token for streaming the mic straight to Deepgram. */
  sttToken: (signal?: AbortSignal) => postTo<SttTokenResponse>("/api/stt/token", {}, signal),
  /** Cloud voice: one sentence in, base64 MP3 out. */
  speech: (body: TtsRequest, signal?: AbortSignal) => postTo<TtsResponse>("/api/tts", body, signal),
};
