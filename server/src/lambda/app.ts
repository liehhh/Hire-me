import type { InterviewService } from "../interview/interviewService.js";
import {
  analyzeRequestSchema,
  evaluateRequestSchema,
  finishRequestSchema,
  respondRequestSchema,
  startRequestSchema,
} from "../interview/inputSchemas.js";
import type { InterviewSession, SessionStore } from "../interview/session.js";
import type { DynamoStore } from "../persistence/dynamoStore.js";
import { errorBody, toAppError } from "../routes/apiErrors.js";
import { AppError } from "../services/gemini/geminiErrors.js";
import { hashToken, readToken, safeEqual, type CookieOptions } from "../jobs/anon.js";
import type { BrokerClient } from "../jobs/brokerClient.js";
import type { InterviewStore } from "../jobs/interviewStore.js";
import { createInterviewApi } from "./interviewApi.js";
import { LIMITS } from "../config.js";
import { issueSttToken, type SttTokenIssuer } from "../services/stt/sttService.js";
import { speak, ttsRequestSchema, type SpeechSynthesizer } from "../services/tts/ttsService.js";

/** The subset of a Lambda Function URL (payload v2) event this app reads. */
export interface UrlEvent {
  rawPath: string;
  body?: string;
  isBase64Encoded?: boolean;
  /** Lower-cased header names (Function URL payload v2). */
  headers?: Record<string, string | undefined>;
  cookies?: string[];
  requestContext: { http: { method: string; sourceIp?: string } };
}

export interface UrlResult {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  /** Set-Cookie values (Function URL payload v2). */
  cookies?: string[];
}

export interface LambdaAppOptions {
  service: InterviewService;
  store: SessionStore;
  db: DynamoStore;
  /** Model name for /api/health. */
  model: string;
  httpRequestsPerMinutePerIp: number;
  /** Gemini-call budget for the whole deployment per UTC day; 0 = unlimited. */
  geminiCallsPerDay: number;
  sessionTtlMs: number;
  /** Saved-interview flow (anonymous cookie, queue-backed planning and evaluation). Omit to answer /api/interviews with 404. */
  saved?: {
    interviews: InterviewStore;
    producer: Pick<BrokerClient, "publish">;
    cookie: CookieOptions;
    /** The page's origin; state-changing requests from any other origin are refused. */
    allowedOrigin?: string;
  };
  maxBodyBytes?: number;
  /** Live transcription for the candidate's voice. Omit to answer /api/stt/token with 404. */
  stt?: {
    issue: SttTokenIssuer;
    model: string;
    /** Transcription sessions per UTC day for the whole deployment; 0 = unlimited. */
    sessionsPerDay: number;
    requestsPerMinutePerIp: number;
  };
  /** Cloud voice. Omit to answer /api/tts with 404. */
  tts?: {
    synthesize: SpeechSynthesizer;
    /** Characters per UTC day for the whole deployment; 0 = unlimited. */
    charsPerDay: number;
    requestsPerMinutePerIp: number;
  };
}

/** Approximate Gemini calls each route spends, for the daily budget. */
const ROUTE_COST = { analyze: 3, start: 1, respond: 1, evaluate: 1, finish: 1 } as const;
type Route = keyof typeof ROUTE_COST;

const json = (statusCode: number, body: unknown, extra: Record<string, string> = {}): UrlResult => ({
  statusCode,
  headers: { "content-type": "application/json", ...extra },
  body: JSON.stringify(body),
});

/**
 * Serverless counterpart of routes/interview.ts. Lambda instances share no
 * memory, so each request loads the session from DynamoDB, runs the unchanged
 * InterviewService against it, then writes it back.
 */
export function createLambdaApp(opts: LambdaAppOptions) {
  const { service, store, db } = opts;
  const maxBodyBytes = opts.maxBodyBytes ?? 512 * 1024;

  async function throttle(ip: string, route: Route) {
    try {
      // Both counters are independent writes, so they go out together.
      const [perIp, day] = await Promise.all([
        db.incrementCounter(`ip#${ip}`, 60, 1),
        opts.geminiCallsPerDay > 0 ? db.incrementCounter("gemini-day", 86_400, ROUTE_COST[route]) : undefined,
      ]);
      if (perIp.total > opts.httpRequestsPerMinutePerIp) {
        throw new AppError("RATE_LIMITED", "Too many requests. Please slow down.", 429, true, perIp.retryAfterSeconds);
      }
      if (day) {
        if (day.total > opts.geminiCallsPerDay) {
          throw new AppError(
            "RATE_LIMITED",
            "The daily interview budget for this app is used up. Try again tomorrow.",
            429,
            true,
            day.retryAfterSeconds
          );
        }
      }
    } catch (err) {
      if (err instanceof AppError) throw err;
      // A counter outage must not take the app down; the Gemini client still enforces its own limits.
      console.warn("[rate-limit] counter unavailable, allowing request:", err);
    }
  }

  /** Per-IP request rate only; the Gemini budget is charged by the worker when it actually calls Gemini. */
  async function throttleIp(ip: string) {
    try {
      const perIp = await db.incrementCounter(`ip#${ip}`, 60, 1);
      if (perIp.total > opts.httpRequestsPerMinutePerIp) {
        throw new AppError("RATE_LIMITED", "Too many requests. Please slow down.", 429, true, perIp.retryAfterSeconds);
      }
    } catch (err) {
      if (err instanceof AppError) throw err;
      console.warn("[rate-limit] counter unavailable, allowing request:", err);
    }
  }

  /** Per-IP request rate plus a whole-deployment daily character budget (the voice is billed per character). */
  async function throttleTts(ip: string, characters: number) {
    const tts = opts.tts;
    if (!tts) return;
    try {
      const [perIp, day] = await Promise.all([
        db.incrementCounter(`tts-ip#${ip}`, 60, 1),
        tts.charsPerDay > 0 ? db.incrementCounter("tts-chars-day", 86_400, characters) : undefined,
      ]);
      if (perIp.total > tts.requestsPerMinutePerIp) {
        throw new AppError("RATE_LIMITED", "Too many requests. Please slow down.", 429, true, perIp.retryAfterSeconds);
      }
      if (day) {
        if (day.total > tts.charsPerDay) {
          throw new AppError(
            "RATE_LIMITED",
            "The daily voice budget for this app is used up. Continue in text mode or try again tomorrow.",
            429,
            false,
            day.retryAfterSeconds
          );
        }
      }
    } catch (err) {
      if (err instanceof AppError) throw err;
      console.warn("[rate-limit] tts counter unavailable, allowing request:", err);
    }
  }

  /** Per-IP request rate plus a whole-deployment daily budget of transcription sessions (billed per minute streamed). */
  async function throttleStt(ip: string) {
    const stt = opts.stt;
    if (!stt) return;
    try {
      const [perIp, day] = await Promise.all([
        db.incrementCounter(`stt-ip#${ip}`, 60, 1),
        stt.sessionsPerDay > 0 ? db.incrementCounter("stt-day", 86_400, 1) : undefined,
      ]);
      if (perIp.total > stt.requestsPerMinutePerIp) {
        throw new AppError("RATE_LIMITED", "Too many requests. Please slow down.", 429, true, perIp.retryAfterSeconds);
      }
      if (day && day.total > stt.sessionsPerDay) {
        throw new AppError(
          "RATE_LIMITED",
          "The daily voice-input budget for this app is used up. Type your answer or try again tomorrow.",
          429,
          false,
          day.retryAfterSeconds
        );
      }
    } catch (err) {
      if (err instanceof AppError) throw err;
      console.warn("[rate-limit] stt counter unavailable, allowing request:", err);
    }
  }

  /** Saved interviews live for weeks; anonymous legacy sessions keep the short TTL. */
  const ttlFor = (session: { ownerHash?: string }) => (session.ownerHash ? LIMITS.savedInterviewTtlMs : opts.sessionTtlMs);

  async function persist(sessionId: string, version: number) {
    const session = store.peek(sessionId);
    if (!session) return;
    await db.save(session, version, ttlFor(session));
  }

  /**
   * A session created for a saved interview belongs to one anonymous cookie. Anyone else, with or without the
   * session id, gets "not found". Sessions from the legacy synchronous flow have no owner and behave as before.
   */
  function guardSession(session: InterviewSession, ownerHash: string | undefined, route: Route) {
    if (!session.ownerHash) return;
    if (!ownerHash || !safeEqual(session.ownerHash, ownerHash)) {
      throw new AppError("SESSION_NOT_FOUND", "This interview session no longer exists on the server.", 404);
    }
    if (route === "finish") {
      throw new AppError("VALIDATION_ERROR", "Finish this interview from its saved page; the report is prepared in the background.", 409);
    }
    // The person may come back long after the idle window; the saved interview is theirs for weeks.
    session.lastActivityAt = new Date().toISOString();
  }

  /** Loads -> runs -> saves, even when the run fails (e.g. a saved answer or a stored report error). */
  async function withSession<T extends { sessionId: string }>(
    sessionId: string,
    route: Route,
    ownerHash: string | undefined,
    run: () => Promise<T>
  ): Promise<T> {
    const loaded = await db.load(sessionId);
    if (loaded) {
      guardSession(loaded.session, ownerHash, route);
      store.set(loaded.session);
    }
    const version = loaded?.version ?? 0;
    let result: T | undefined;
    try {
      result = await run();
      return result;
    } finally {
      try {
        if (loaded) await persist(sessionId, version);
        // /start can rebuild a lost session under a new id from client-held profiles.
        if (result && result.sessionId !== sessionId) await persist(result.sessionId, 0);
      } finally {
        store.delete(sessionId);
        if (result) store.delete(result.sessionId);
      }
    }
  }

  /**
   * Scores an answer without holding the session: the (slow) Gemini call runs
   * on a read-only copy, then the result is committed to whatever the session
   * looks like by then, retrying if another request saved in between.
   */
  async function evaluate(body: unknown, ownerHash: string | undefined) {
    const input = evaluateRequestSchema.parse(body);
    const loaded = await db.load(input.sessionId);
    if (!loaded) throw new AppError("SESSION_NOT_FOUND", "This interview session no longer exists on the server.", 404);
    guardSession(loaded.session, ownerHash, "evaluate");
    const result = await service.runEvaluation(loaded.session, input.questionId);
    const reply = { sessionId: input.sessionId, questionId: input.questionId, evaluated: Boolean(result) };
    if (!result) return reply;

    let current = loaded;
    for (let attempt = 0; ; attempt++) {
      service.applyEvaluation(current.session, result);
      try {
        await db.save(current.session, current.version, ttlFor(current.session));
        return reply;
      } catch (err) {
        const conflict = err instanceof AppError && err.httpStatus === 409;
        if (!conflict || attempt >= 2) throw err;
        const fresh = await db.load(input.sessionId);
        if (!fresh) throw err;
        current = fresh;
      }
    }
  }

  async function dispatch(route: Route, body: unknown, ownerHash: string | undefined): Promise<unknown> {
    switch (route) {
      case "analyze": {
        const result = await service.analyze(analyzeRequestSchema.parse(body));
        try {
          await persist(result.sessionId, 0);
        } finally {
          store.delete(result.sessionId);
        }
        return result;
      }
      case "start": {
        const input = startRequestSchema.parse(body);
        return withSession(input.sessionId, "start", ownerHash, () => service.start(input));
      }
      case "respond": {
        const input = respondRequestSchema.parse(body);
        return withSession(input.sessionId, "respond", ownerHash, () => service.respond(input));
      }
      case "evaluate":
        return evaluate(body, ownerHash);
      case "finish": {
        const input = finishRequestSchema.parse(body);
        const { report } = await withSession(input.sessionId, "finish", ownerHash, async () => ({
          sessionId: input.sessionId,
          report: await service.finish(input),
        }));
        return { report };
      }
    }
  }

  const interviewApi = opts.saved
    ? createInterviewApi({
        interviews: opts.saved.interviews,
        producer: opts.saved.producer,
        db,
        service,
        store,
        cookie: opts.saved.cookie,
        allowedOrigin: opts.saved.allowedOrigin,
        throttle: throttleIp,
      })
    : undefined;

  /** Who is calling: the digest of their anonymous cookie, if they have one. */
  const callerHash = (event: UrlEvent) => {
    const token = opts.saved && readToken(event, opts.saved.cookie);
    return token ? hashToken(token) : undefined;
  };

  return async function handle(event: UrlEvent): Promise<UrlResult> {
    const { method, sourceIp } = event.requestContext.http;
    const path = event.rawPath.replace(/\/+$/, "");
    try {
      if (method === "GET" && path === "/api/health") return json(200, { ok: true, model: opts.model });

      if (method === "POST" && path === "/api/stt/token") {
        if (!opts.stt) throw new AppError("VALIDATION_ERROR", "Not found.", 404);
        await throttleStt(sourceIp ?? "unknown");
        return json(200, await issueSttToken(opts.stt.issue, opts.stt.model));
      }

      if (method === "POST" && path === "/api/tts") {
        if (!opts.tts) throw new AppError("VALIDATION_ERROR", "Not found.", 404);
        const raw = event.isBase64Encoded ? Buffer.from(event.body ?? "", "base64").toString("utf8") : (event.body ?? "");
        if (Buffer.byteLength(raw) > 8 * 1024) throw new AppError("VALIDATION_ERROR", "Request body is too large.", 413);
        const body: unknown = raw ? JSON.parse(raw) : {};
        const { text } = ttsRequestSchema.parse(body);
        await throttleTts(sourceIp ?? "unknown", text.length);
        return json(200, await speak(opts.tts.synthesize, body));
      }

      if (path === "/api/interviews" || path.startsWith("/api/interviews/")) {
        if (!interviewApi) throw new AppError("VALIDATION_ERROR", "Not found.", 404);
        const raw = event.isBase64Encoded ? Buffer.from(event.body ?? "", "base64").toString("utf8") : (event.body ?? "");
        if (Buffer.byteLength(raw) > maxBodyBytes) throw new AppError("VALIDATION_ERROR", "Request body is too large.", 413);
        return await interviewApi(event, path, raw);
      }

      const match = /^\/api\/interview\/(analyze|start|respond|evaluate|finish)$/.exec(path);
      if (method !== "POST" || !match) throw new AppError("VALIDATION_ERROR", "Not found.", 404);
      const route = match[1] as Route;

      const raw = event.isBase64Encoded ? Buffer.from(event.body ?? "", "base64").toString("utf8") : (event.body ?? "");
      if (Buffer.byteLength(raw) > maxBodyBytes) throw new AppError("VALIDATION_ERROR", "Request body is too large.", 413);

      await throttle(sourceIp ?? "unknown", route);
      return json(200, await dispatch(route, raw ? JSON.parse(raw) : {}, callerHash(event)));
    } catch (err) {
      const appErr = toAppError(err);
      return json(
        appErr.httpStatus,
        errorBody(appErr),
        appErr.retryAfterSeconds ? { "retry-after": String(appErr.retryAfterSeconds) } : {}
      );
    }
  };
}
