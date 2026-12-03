import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { GetCommand, PutCommand, TransactWriteCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { randomUUID } from "node:crypto";
import type { AnalyzeRequest, AnalyzeResponse, InterviewReport, InterviewView, JobView } from "../../../shared/interviewTypes.js";
import { LIMITS } from "../config.js";
import { AppError } from "../services/gemini/geminiErrors.js";
import { safeEqual } from "./anon.js";
import type { BrokerJob, JobType } from "./brokerClient.js";

type DocClient = Pick<DynamoDBDocumentClient, "send">;

export type JobUnit = "plan" | "evaluation";

export const TYPE_OF: Record<JobUnit, JobType> = { plan: "interview.plan", evaluation: "interview.evaluate" };
export const UNIT_OF: Record<JobType, JobUnit> = { "interview.plan": "plan", "interview.evaluate": "evaluation" };

/** One unit of background work. The jobId is stable for the life of a generation, across every publish and redelivery. */
export interface JobRec {
  jobId: string;
  generation: number;
  state: "pending" | "ready" | "failed";
  /** Tries started by the worker. Bounded by LIMITS.jobMaxAttempts. */
  attempts: number;
  createdAt: number;
  /** True while the broker has not confirmed this job: the outbox sweeper publishes it again. */
  needsPublish: boolean;
  /** Do not publish before this time (backoff). */
  notBefore?: number;
  /** A worker holds the job until this time. */
  runningUntil?: number;
  message?: string;
  retryable?: boolean;
}

export interface InterviewItem {
  pk: string;
  v: number;
  interviewId: string;
  ownerHash: string;
  createdAt: number;
  setup: AnalyzeRequest;
  plan: JobRec;
  analysis?: AnalyzeResponse;
  sessionId?: string;
  evaluation?: JobRec;
  report?: InterviewReport;
  /** Set by the explicit "Edit inputs" action; a new submission creates a new interview, so it never needs clearing. */
  editing?: boolean;
  expiresAt: number;
}

interface UserItem {
  pk: string;
  v: number;
  /** The interview "resume" opens. Absent after an explicit start-again, until the next interview is created. */
  latest?: string;
  ids: string[];
  expiresAt: number;
}

interface OutboxItem {
  pk: string;
  v: number;
  /** `${type}|${interviewId}|${jobId}` — none of the three may contain "|". */
  entries: string[];
}

const OUTBOX_KEY = "OUTBOX";
/**
 * The user index outlives the interviews it points to: an interview can be written up to ~a TTL after the index
 * entry was, so the index gets three TTLs to never expire first (a missing interview just reads as "none").
 */
const USER_TTL_MS = 3 * LIMITS.savedInterviewTtlMs;
/** A read renews the records once less than this much of their TTL is left (a write every few days, not on every poll). */
const RENEW_WHEN_LEFT_MS = LIMITS.savedInterviewTtlMs - 5 * 24 * 60 * 60_000;
const MAX_IDS_PER_USER = 50;
const CONFLICT_RETRIES = 6;

const isConflict = (err: unknown) =>
  err instanceof ConditionalCheckFailedException ||
  ["ConditionalCheckFailedException", "TransactionCanceledException"].includes((err as { name?: string })?.name ?? "");

const plain = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T; // DynamoDB rejects `undefined`

export function jobIdFor(unit: JobUnit, interviewId: string, generation: number): string {
  return `${unit === "plan" ? "plan" : "eval"}-${interviewId}-${generation}`;
}

export function entryOf(job: BrokerJob): string {
  return `${job.type}|${job.interviewId}|${job.jobId}`;
}

export function parseEntry(entry: string): BrokerJob | undefined {
  const [type, interviewId, id, extra] = entry.split("|");
  if ((type !== "interview.plan" && type !== "interview.evaluate") || !interviewId || !id || extra !== undefined) return undefined;
  return { type, interviewId, jobId: id };
}

/** What the browser is told about a job. A pending job past its deadline reads as failed, so the page never spins forever. */
export function jobView(rec: JobRec, now: number): JobView {
  if (rec.state === "ready") return { state: "ready" };
  if (rec.state === "pending" && now - rec.createdAt > LIMITS.jobDeadlineMs) {
    return { state: "failed", message: "This is taking longer than expected. Please retry.", retryable: true };
  }
  if (rec.state === "failed") return { state: "failed", message: rec.message, retryable: rec.retryable ?? true };
  return { state: "pending" };
}

export function viewOf(item: InterviewItem, now: number): InterviewView {
  const plan = jobView(item.plan, now);
  return plain({
    interviewId: item.interviewId,
    createdAt: new Date(item.createdAt).toISOString(),
    setup: item.setup,
    plan,
    analysis: plan.state === "ready" ? item.analysis : undefined,
    evaluation: item.evaluation && jobView(item.evaluation, now),
    report: item.evaluation?.state === "ready" ? item.report : undefined,
    editing: item.editing ? true : undefined,
  });
}

export class InterviewStore {
  constructor(
    private readonly db: DocClient,
    private readonly table: string,
    readonly now: () => number = Date.now
  ) {}

  private expires(ttlMs = LIMITS.savedInterviewTtlMs) {
    return Math.floor((this.now() + ttlMs) / 1000);
  }

  private async get<T>(pk: string): Promise<T | undefined> {
    const out = await this.db.send(new GetCommand({ TableName: this.table, Key: { pk }, ConsistentRead: true }));
    return out.Item as T | undefined;
  }

  /** Every write is a compare-and-set on `v`, written together in one transaction when several items change. */
  private async write(puts: { item: object; expected: number }[]): Promise<void> {
    const op = (p: (typeof puts)[number]) => ({
      TableName: this.table,
      Item: plain({ ...p.item, v: p.expected + 1 }),
      ConditionExpression: "attribute_not_exists(pk) OR v = :expected",
      ExpressionAttributeValues: { ":expected": p.expected },
    });
    if (puts.length === 1) await this.db.send(new PutCommand(op(puts[0]!)));
    else await this.db.send(new TransactWriteCommand({ TransactItems: puts.map((p) => ({ Put: op(p) })) }));
  }

  private async retrying<T>(attempt: () => Promise<T>): Promise<T> {
    for (let i = 0; ; i++) {
      try {
        return await attempt();
      } catch (err) {
        if (!isConflict(err)) throw err;
        if (i >= CONFLICT_RETRIES) throw new AppError("INTERNAL_ERROR", "This interview is busy. Retry in a moment.", 409, true, 2);
        await new Promise((r) => setTimeout(r, 20 + Math.random() * 60 * (i + 1)));
      }
    }
  }

  // ---- reads --------------------------------------------------------------

  /** The interview, only if `ownerHash` owns it. A stranger gets the same `undefined` as a missing id. */
  async getOwned(interviewId: string, ownerHash: string): Promise<InterviewItem | undefined> {
    const item = await this.getAny(interviewId);
    return item && safeEqual(item.ownerHash, ownerHash) ? item : undefined;
  }

  /** Server-side only (the worker): no owner check, never exposed to a request. */
  getAny(interviewId: string): Promise<InterviewItem | undefined> {
    return this.get<InterviewItem>(`I#${interviewId}`);
  }

  async latestFor(ownerHash: string): Promise<InterviewItem | undefined> {
    const user = await this.get<UserItem>(`U#${ownerHash}`);
    return user?.latest ? this.getOwned(user.latest, ownerHash) : undefined;
  }

  // ---- outbox -------------------------------------------------------------

  async outboxEntries(): Promise<string[]> {
    return (await this.get<OutboxItem>(OUTBOX_KEY))?.entries ?? [];
  }

  async outboxRemove(entry: string): Promise<void> {
    await this.retrying(async () => {
      const box = await this.get<OutboxItem>(OUTBOX_KEY);
      if (!box || !box.entries.includes(entry)) return;
      await this.write([{ item: { ...box, entries: box.entries.filter((e) => e !== entry) }, expected: box.v }]);
    });
  }

  private withEntry(box: OutboxItem | undefined, entry: string): OutboxItem {
    const entries = box?.entries ?? [];
    return { pk: OUTBOX_KEY, v: box?.v ?? 0, entries: entries.includes(entry) ? entries : [...entries, entry] };
  }

  // ---- writes -------------------------------------------------------------

  private newJob(unit: JobUnit, interviewId: string, generation: number): JobRec {
    return { jobId: jobIdFor(unit, interviewId, generation), generation, state: "pending", attempts: 0, createdAt: this.now(), needsPublish: true };
  }

  /**
   * Saves the full setup, a pending planning job and the outbox entry for it in one transaction.
   * When this resolves, the work is durable whatever happens to the publish.
   */
  async createInterview(ownerHash: string, setup: AnalyzeRequest): Promise<{ item: InterviewItem; job: BrokerJob }> {
    const interviewId = randomUUID();
    const plan = this.newJob("plan", interviewId, 1);
    const job: BrokerJob = { type: "interview.plan", interviewId, jobId: plan.jobId };
    const item = await this.retrying(async () => {
      const [user, box] = await Promise.all([this.get<UserItem>(`U#${ownerHash}`), this.get<OutboxItem>(OUTBOX_KEY)]);
      const created: InterviewItem = {
        pk: `I#${interviewId}`,
        v: 0,
        interviewId,
        ownerHash,
        createdAt: this.now(),
        setup,
        plan,
        expiresAt: this.expires(),
      };
      const nextUser: UserItem = {
        pk: `U#${ownerHash}`,
        v: user?.v ?? 0,
        latest: interviewId,
        ids: [...(user?.ids ?? []), interviewId].slice(-MAX_IDS_PER_USER),
        expiresAt: this.expires(USER_TTL_MS),
      };
      await this.write([
        { item: created, expected: 0 },
        { item: nextUser, expected: user?.v ?? 0 },
        { item: this.withEntry(box, entryOf(job)), expected: box?.v ?? 0 },
      ]);
      return { ...created, v: 1 };
    });
    return { item, job };
  }

  /**
   * Read-modify-write of one interview. `change` returns the new item (or none, for "no change") plus a result.
   * With `outbox`, that job's entry is written in the same transaction. Returns undefined when the interview does not exist.
   */
  async mutate<R>(
    interviewId: string,
    change: (item: InterviewItem) => { item?: InterviewItem; result: R },
    opts: { outbox?: BrokerJob } = {}
  ): Promise<{ item: InterviewItem; result: R } | undefined> {
    return this.retrying(async () => {
      const current = await this.getAny(interviewId);
      if (!current) return undefined;
      const { item, result } = change(structuredClone(current));
      if (!item) return { item: current, result };
      const next = { ...item, expiresAt: this.expires() };
      if (opts.outbox) {
        const box = await this.get<OutboxItem>(OUTBOX_KEY);
        await this.write([
          { item: next, expected: current.v },
          { item: this.withEntry(box, entryOf(opts.outbox)), expected: box?.v ?? 0 },
        ]);
      } else {
        await this.write([{ item: next, expected: current.v }]);
      }
      return { item: { ...next, v: current.v + 1 }, result };
    });
  }

  /**
   * Called when the owner reads their interview: keeps a returning person's records alive.
   * `renewed` tells the caller to renew the session record too. Best effort: a failure never fails the read.
   */
  async touch(item: InterviewItem): Promise<{ item: InterviewItem; renewed: boolean }> {
    if (item.expiresAt * 1000 - this.now() > RENEW_WHEN_LEFT_MS) return { item, renewed: false };
    try {
      const out = await this.mutate(item.interviewId, (it) => ({ item: it, result: undefined }));
      await this.retrying(async () => {
        const user = await this.get<UserItem>(`U#${item.ownerHash}`);
        if (user) await this.write([{ item: { ...user, expiresAt: this.expires(USER_TTL_MS) }, expected: user.v }]);
      });
      return { item: out?.item ?? item, renewed: true };
    } catch (err) {
      console.warn("[jobs] could not renew a saved interview:", err);
      return { item, renewed: false };
    }
  }

  /** Records that the broker confirmed the job, then drops it from the outbox. */
  async markPublished(job: BrokerJob): Promise<void> {
    const unit = UNIT_OF[job.type];
    await this.mutate(job.interviewId, (item) => {
      const rec = item[unit];
      if (!rec || rec.jobId !== job.jobId || !rec.needsPublish) return { result: undefined };
      rec.needsPublish = false;
      return { item, result: undefined };
    });
    await this.outboxRemove(entryOf(job));
  }

  /**
   * The explicit "start again": stops `interviewId` from being this owner's resumable interview. Compare-and-set on
   * the user index, so it only clears when that interview is still the latest (a stale tab cannot clear a newer
   * one) and repeating it is a no-op. The interview, its report and the anonymous identity are untouched; nothing is queued.
   */
  async clearLatest(ownerHash: string, interviewId: string): Promise<void> {
    await this.retrying(async () => {
      const user = await this.get<UserItem>(`U#${ownerHash}`);
      if (!user || user.latest !== interviewId) return;
      const { latest: _cleared, ...rest } = user;
      await this.write([{ item: rest, expected: user.v }]);
    });
  }

  /**
   * The explicit "Edit inputs": resume should open the populated setup form for `interviewId`. Only the owner's current
   * interview is changed (a stale tab gets the real current one back, untouched); an interview with a report is left
   * alone (that is "start again"). Repeating it is a no-op. Nothing is queued and no job state changes.
   * Returns the owner's current interview after the call (undefined when there is none), or "missing" if `interviewId` is not theirs.
   */
  async markEditing(ownerHash: string, interviewId: string): Promise<InterviewItem | undefined | "missing"> {
    if (!(await this.getOwned(interviewId, ownerHash))) return "missing";
    const user = await this.get<UserItem>(`U#${ownerHash}`);
    if (user?.latest !== interviewId) return this.latestFor(ownerHash);
    const out = await this.mutate(interviewId, (item) =>
      item.editing || item.evaluation ? { result: undefined } : { item: { ...item, editing: true }, result: undefined }
    );
    return out?.item;
  }

  /** Starts the evaluation job once the transcript is saved. Idempotent: an existing evaluation is left as it is. */
  async startEvaluation(interviewId: string, ownerHash: string): Promise<{ item: InterviewItem; job?: BrokerJob } | undefined> {
    if (!(await this.getOwned(interviewId, ownerHash))) return undefined;
    const evaluation = this.newJob("evaluation", interviewId, 1);
    const job: BrokerJob = { type: "interview.evaluate", interviewId, jobId: evaluation.jobId };
    const out = await this.mutate(
      interviewId,
      (item) => (item.evaluation ? { result: false } : { item: { ...item, evaluation }, result: true }),
      { outbox: job }
    );
    return out && { item: out.item, job: out.result ? job : undefined };
  }

  /** The "Retry" action: a failed (or timed-out) job becomes a new generation with a new stable jobId. */
  async retryJob(interviewId: string, ownerHash: string, unit: JobUnit): Promise<{ item: InterviewItem; job?: BrokerJob } | undefined> {
    const owned = await this.getOwned(interviewId, ownerHash);
    if (!owned) return undefined;
    const prior = owned[unit];
    if (!prior || jobView(prior, this.now()).state !== "failed") return { item: owned };
    const next = this.newJob(unit, interviewId, prior.generation + 1);
    const job: BrokerJob = { type: TYPE_OF[unit], interviewId, jobId: next.jobId };
    const out = await this.mutate(
      interviewId,
      (item) => {
        // Re-checked inside the compare-and-set: two clicks create one new generation.
        const rec = item[unit];
        if (!rec || rec.generation !== prior.generation) return { result: false };
        return { item: { ...item, [unit]: next }, result: true };
      },
      { outbox: job }
    );
    return out && { item: out.item, job: out.result ? job : undefined };
  }
}
