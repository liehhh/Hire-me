import { LIMITS } from "../config.js";
import type { InterviewService } from "../interview/interviewService.js";
import { analyzeRequestSchema } from "../interview/inputSchemas.js";
import type { SessionStore } from "../interview/session.js";
import type { DynamoStore } from "../persistence/dynamoStore.js";
import { AppError } from "../services/gemini/geminiErrors.js";
import { BrokerError, type BrokerClient, type Claimed } from "./brokerClient.js";
import { UNIT_OF, type InterviewItem, type InterviewStore, type JobUnit } from "./interviewStore.js";
import { flushOutbox } from "./publisher.js";

export interface WorkerDeps {
  broker: Pick<BrokerClient, "claim" | "ack" | "publish">;
  interviews: InterviewStore;
  db: DynamoStore;
  service: InterviewService;
  store: SessionStore;
  /** Whole-deployment Gemini calls per UTC day, shared with the API's own budget; 0 = unlimited. */
  geminiCallsPerDay: number;
  now?: () => number;
}

/** Gemini calls one job spends, for the daily budget (same figures as the synchronous routes). */
const COST: Record<JobUnit, number> = { plan: 3, evaluation: 1 };
/** Longest wait the job's own backoff will honour; a longer quota window is reported to the person instead. */
const MAX_WAIT_MS = 10 * 60_000;
/** How long one attempt owns a job. Longer than the worker's runtime, so a crashed attempt frees it soon after. */
const LOCK_MS = 6 * 60_000;
/** A new job is started only with at least this much runtime left (a job can take ~2 minutes). */
const MIN_START_MS = 150_000;

const BUSY_MESSAGE = "The interviewer service is busy right now. Please try again in a few minutes.";

type Lock = { kind: "skip" } | { kind: "busy" } | { kind: "run"; attempts: number; item: InterviewItem };

async function chargeBudget(deps: WorkerDeps, unit: JobUnit) {
  if (deps.geminiCallsPerDay <= 0) return;
  let total: number;
  let retryAfterSeconds: number;
  try {
    ({ total, retryAfterSeconds } = await deps.db.incrementCounter("gemini-day", 86_400, COST[unit]));
  } catch (err) {
    console.warn("[jobs] budget counter unavailable, continuing:", err);
    return;
  }
  if (total > deps.geminiCallsPerDay) {
    throw new AppError("RATE_LIMITED", "The daily interview budget for this app is used up. Try again tomorrow.", 429, true, retryAfterSeconds);
  }
}

/** Existing Gemini path: InterviewService.analyze creates the session; it is saved under the owner's hash. */
async function runPlan(deps: WorkerDeps, item: InterviewItem, jobId: string) {
  const analysis = await deps.service.analyze(analyzeRequestSchema.parse(item.setup));
  const session = deps.store.peek(analysis.sessionId);
  if (!session) throw new AppError("INTERNAL_ERROR", "Planning produced no session.", 500, true);
  session.ownerHash = item.ownerHash;
  session.interviewId = item.interviewId;
  try {
    await deps.db.save(session, 0, LIMITS.savedInterviewTtlMs);
  } finally {
    deps.store.delete(analysis.sessionId);
  }
  await deps.interviews.mutate(item.interviewId, (it) => {
    const rec = it.plan;
    if (rec.jobId !== jobId || rec.state !== "pending") return { result: false };
    rec.state = "ready";
    delete rec.runningUntil;
    delete rec.message;
    it.analysis = analysis;
    it.sessionId = analysis.sessionId;
    return { item: it, result: true };
  });
}

/** Existing Gemini path: InterviewService.finish. An already-saved report is returned as is, never regenerated. */
async function runEvaluation(deps: WorkerDeps, item: InterviewItem, jobId: string) {
  if (!item.sessionId) throw new AppError("SESSION_NOT_FOUND", "This interview has no saved session.", 404);
  const loaded = await deps.db.load(item.sessionId);
  if (!loaded) throw new AppError("SESSION_NOT_FOUND", "This interview's transcript is no longer stored.", 404);
  deps.store.set(loaded.session);
  let report;
  try {
    // The transcript was saved when the interview ended, so there is nothing to merge; retry:true because
    // the job layer, not the page, decides when to spend another attempt.
    report = await deps.service.finish({ sessionId: item.sessionId, transcript: [], retry: true });
  } finally {
    try {
      await deps.db.save(loaded.session, loaded.version, LIMITS.savedInterviewTtlMs);
    } catch (err) {
      console.warn(`[jobs] could not save the session after ${jobId}:`, err);
    }
    deps.store.delete(item.sessionId);
  }
  await deps.interviews.mutate(item.interviewId, (it) => {
    const rec = it.evaluation;
    if (!rec || rec.jobId !== jobId || rec.state !== "pending") return { result: false };
    rec.state = "ready";
    delete rec.runningUntil;
    delete rec.message;
    it.report = report;
    return { item: it, result: true };
  });
}

/** Retry later (same jobId, through the outbox) or give up with a message the person can read. */
async function settleFailure(deps: WorkerDeps, claimed: Claimed, unit: JobUnit, attempts: number, err: unknown) {
  const e = err instanceof AppError ? err : new AppError("INTERNAL_ERROR", "Something went wrong on the server.", 500, true);
  const { job } = claimed;
  const now = (deps.now ?? Date.now)();
  const waitMs = (e.retryAfterSeconds ?? 0) * 1000;
  const longWait = waitMs > MAX_WAIT_MS;
  // Malformed output is not an outage: asking again rarely changes it, so it gets one extra try, not the full ladder.
  const maxTries = e.code === "GEMINI_INVALID_OUTPUT" ? Math.min(2, LIMITS.jobMaxAttempts) : LIMITS.jobMaxAttempts;
  const retry = e.retryable && attempts < maxTries && !longWait;
  console.warn(`[jobs] ${job.jobId} attempt ${attempts}/${LIMITS.jobMaxAttempts} failed: ${e.code}${retry ? ", will retry" : ", giving up"}`);

  const backoff = LIMITS.jobBackoffMs[Math.min(attempts, LIMITS.jobBackoffMs.length) - 1] ?? 60_000;
  await deps.interviews.mutate(
    job.interviewId,
    (it) => {
      const rec = it[unit];
      if (!rec || rec.jobId !== job.jobId || rec.state !== "pending") return { result: undefined };
      delete rec.runningUntil;
      if (retry) {
        rec.needsPublish = true;
        rec.notBefore = now + Math.max(backoff, waitMs);
      } else {
        rec.state = "failed";
        rec.needsPublish = false;
        rec.message = e.retryable && !longWait ? BUSY_MESSAGE : e.message;
        rec.retryable = e.retryable;
      }
      return { item: it, result: undefined };
    },
    retry ? { outbox: job } : {}
  );
}

async function acknowledge(deps: WorkerDeps, claimed: Claimed) {
  try {
    await deps.broker.ack(claimed.receipt);
  } catch (err) {
    // Unknown outcome: the job may come back, and will be recognised as done.
    const status = err instanceof BrokerError ? `${err.status} ${err.code}` : "error";
    console.warn(`[jobs] ack of ${claimed.job.jobId} not confirmed (${status})`);
  }
}

/**
 * One claimed job, start to finish. Order matters: result saved first, acknowledgement last.
 * Redelivery is normal: a job whose result is already saved (or that was superseded) is only acknowledged.
 */
export async function processClaimed(deps: WorkerDeps, claimed: Claimed): Promise<void> {
  const { job } = claimed;
  const unit = UNIT_OF[job.type];
  const now = (deps.now ?? Date.now)();

  const locked = await deps.interviews.mutate<Lock>(job.interviewId, (item) => {
    const rec = item[unit];
    if (!rec || rec.jobId !== job.jobId || rec.state !== "pending") return { result: { kind: "skip" } };
    if (rec.runningUntil && rec.runningUntil > now) return { result: { kind: "busy" } };
    if (rec.attempts >= LIMITS.jobMaxAttempts) {
      // Crashes and timeouts count too, so a job that keeps killing its worker still ends.
      rec.state = "failed";
      rec.needsPublish = false;
      rec.message = BUSY_MESSAGE;
      rec.retryable = true;
      delete rec.runningUntil;
      return { item, result: { kind: "skip" } };
    }
    rec.attempts += 1;
    rec.runningUntil = now + LOCK_MS;
    rec.needsPublish = false; // the broker holds it now
    return { item, result: { kind: "run", attempts: rec.attempts, item: structuredClone(item) } };
  });

  if (!locked || locked.result.kind === "skip") return void (await acknowledge(deps, claimed));
  if (locked.result.kind === "busy") return; // another attempt is on it; the lease expires and a redelivery finds it done
  const { attempts, item } = locked.result;

  try {
    await chargeBudget(deps, unit);
    if (unit === "plan") await runPlan(deps, item, job.jobId);
    else await runEvaluation(deps, item, job.jobId);
  } catch (err) {
    try {
      await settleFailure(deps, claimed, unit, attempts, err);
    } catch (settleErr) {
      console.error(`[jobs] could not record the failure of ${job.jobId}; leaving it unacknowledged:`, settleErr);
      return;
    }
  }
  await acknowledge(deps, claimed);
}

/** One scheduled invocation: re-publish what is due, then claim and process until the queue is empty or time runs short. */
export async function runWorker(deps: WorkerDeps, timeLeftMs: () => number): Promise<{ published: number; processed: number }> {
  let published = 0;
  try {
    published = await flushOutbox(deps.broker, deps.interviews, (deps.now ?? Date.now)());
  } catch (err) {
    console.warn("[jobs] outbox sweep failed:", err);
  }

  let processed = 0;
  while (timeLeftMs() > MIN_START_MS) {
    let claimed: Claimed | undefined;
    try {
      claimed = await deps.broker.claim();
    } catch (err) {
      const status = err instanceof BrokerError ? `${err.status} ${err.code}` : "error";
      console.warn(`[jobs] claim stopped: ${status}`);
      break;
    }
    if (!claimed) break;
    try {
      await processClaimed(deps, claimed);
    } catch (err) {
      console.error(`[jobs] ${claimed.job.jobId} left unacknowledged after an unexpected error:`, err);
    }
    processed++;
  }
  return { published, processed };
}
