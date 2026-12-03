import type { InterviewEnvelope, InterviewView } from "../../../shared/interviewTypes.js";
import type { InterviewService } from "../interview/interviewService.js";
import { analyzeRequestSchema, finishInterviewRequestSchema, retryInterviewRequestSchema } from "../interview/inputSchemas.js";
import type { SessionStore } from "../interview/session.js";
import { LIMITS } from "../config.js";
import type { DynamoStore } from "../persistence/dynamoStore.js";
import { AppError } from "../services/gemini/geminiErrors.js";
import { buildCookie, hashToken, newToken, readToken, safeEqual, type CookieOptions } from "../jobs/anon.js";
import type { BrokerClient, BrokerJob } from "../jobs/brokerClient.js";
import { viewOf, type InterviewItem, type InterviewStore } from "../jobs/interviewStore.js";
import { publishJob } from "../jobs/publisher.js";
import type { UrlEvent, UrlResult } from "./app.js";

export interface InterviewApiOptions {
  interviews: InterviewStore;
  producer: Pick<BrokerClient, "publish">;
  db: DynamoStore;
  service: InterviewService;
  store: SessionStore;
  cookie: CookieOptions;
  /** The one browser origin allowed to make state-changing requests (CSRF defence for SameSite=None cookies). */
  allowedOrigin?: string;
  /** Per-IP request limit. */
  throttle: (ip: string) => Promise<void>;
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const notFound = () => new AppError("SESSION_NOT_FOUND", "That interview was not found on this browser.", 404);

/**
 * The saved-interview API. Identity is the anonymous cookie alone; an interview id is never enough to read or
 * change anything. A request for someone else's interview answers exactly like a request for a missing one.
 */
export function createInterviewApi(opts: InterviewApiOptions) {
  const { interviews } = opts;

  const reply = (statusCode: number, view: InterviewView | null, cookies: string[] = []): UrlResult => ({
    statusCode,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
    body: JSON.stringify({ interview: view } satisfies InterviewEnvelope),
    ...(cookies.length ? { cookies } : {}),
  });

  const view = (item: InterviewItem) => viewOf(item, interviews.now());

  async function publish(job: BrokerJob | undefined) {
    if (job) await publishJob(opts.producer, interviews, job);
  }

  /** A returning visit renews the saved records (interview, user index, session) so they outlive "come back in a month". */
  async function renewOnRead(item: InterviewItem): Promise<InterviewItem> {
    const out = await interviews.touch(item);
    if (out.renewed && item.sessionId) {
      try {
        const loaded = await opts.db.load(item.sessionId);
        if (loaded) await opts.db.save(loaded.session, loaded.version, LIMITS.savedInterviewTtlMs);
      } catch (err) {
        console.warn("[jobs] could not renew the session record:", err);
      }
    }
    return out.item;
  }

  async function finish(id: string, ownerHash: string, body: unknown): Promise<InterviewView> {
    const input = finishInterviewRequestSchema.parse(body);
    const owned = await interviews.getOwned(id, ownerHash);
    if (!owned) throw notFound();
    if (owned.evaluation) return view(owned); // already saved: ending twice is harmless
    if (owned.plan.state !== "ready" || !owned.sessionId) {
      throw new AppError("VALIDATION_ERROR", "This interview's plan is not ready yet.", 409);
    }

    // 1. The transcript, durably: the session is closed and saved.
    const loaded = await opts.db.load(owned.sessionId);
    if (!loaded || !loaded.session.ownerHash || !safeEqual(loaded.session.ownerHash, ownerHash)) throw notFound();
    opts.store.set(loaded.session);
    try {
      opts.service.endInterview(loaded.session, input.transcript);
      await opts.db.save(loaded.session, loaded.version, LIMITS.savedInterviewTtlMs);
    } finally {
      opts.store.delete(owned.sessionId);
    }

    // 2. The pending evaluation job, durably. Only then is success returned.
    const started = await interviews.startEvaluation(id, ownerHash);
    if (!started) throw notFound();
    // 3. Publish. If this fails the job stays in the outbox and the worker's sweep sends it.
    await publish(started.job);
    return view(started.item);
  }

  return async function handle(event: UrlEvent, path: string, rawBody: string): Promise<UrlResult> {
    const { method, sourceIp } = event.requestContext.http;
    const segments = path.split("/").filter(Boolean).slice(2); // after "api/interviews"
    const token = readToken(event, opts.cookie);
    const ownerHash = token ? hashToken(token) : undefined;

    if (method === "POST") {
      const origin = event.headers?.origin;
      if (opts.allowedOrigin && origin && origin !== opts.allowedOrigin) throw new AppError("VALIDATION_ERROR", "Request not allowed.", 403);
    }
    const body = () => (rawBody ? (JSON.parse(rawBody) as unknown) : {});
    const idOf = () => {
      const id = segments[0];
      if (!id || !ID_PATTERN.test(id) || !ownerHash) throw notFound();
      return id;
    };

    // GET /api/interviews/current
    if (method === "GET" && segments.length === 1 && segments[0] === "current") {
      const item = ownerHash ? await interviews.latestFor(ownerHash) : undefined;
      return reply(200, item ? view(await renewOnRead(item)) : null);
    }

    // POST /api/interviews
    if (method === "POST" && segments.length === 0) {
      await opts.throttle(sourceIp ?? "unknown");
      const setup = analyzeRequestSchema.parse(body());
      const fresh = token ?? newToken();
      const { item, job } = await interviews.createInterview(hashToken(fresh), setup);
      await publish(job);
      return reply(201, view(item), [buildCookie(fresh, opts.cookie)]);
    }

    // GET /api/interviews/:id
    if (method === "GET" && segments.length === 1) {
      const item = await interviews.getOwned(idOf(), ownerHash!);
      if (!item) throw notFound();
      return reply(200, view(await renewOnRead(item)));
    }

    if (method === "POST" && segments.length === 2) {
      const id = idOf();
      await opts.throttle(sourceIp ?? "unknown");

      // POST /api/interviews/:id/finish
      if (segments[1] === "finish") return reply(200, await finish(id, ownerHash!, body()));

      // POST /api/interviews/:id/reset: "start again" — this interview stops being the one a refresh resumes.
      if (segments[1] === "reset") {
        await interviews.clearLatest(ownerHash!, id); // scoped to `id`; a stranger's or stale id changes nothing
        return reply(200, null);
      }

      // POST /api/interviews/:id/edit: "Edit inputs" — resume opens the populated setup form. Queues nothing.
      if (segments[1] === "edit") {
        const out = await interviews.markEditing(ownerHash!, id);
        if (out === "missing") throw notFound();
        return reply(200, out ? view(out) : null);
      }

      // POST /api/interviews/:id/retry
      if (segments[1] === "retry") {
        const { job: unit } = retryInterviewRequestSchema.parse(body());
        const out = await interviews.retryJob(id, ownerHash!, unit);
        if (!out) throw notFound();
        await publish(out.job);
        return reply(200, view(out.item));
      }
    }

    throw new AppError("VALIDATION_ERROR", "Not found.", 404);
  };
}
