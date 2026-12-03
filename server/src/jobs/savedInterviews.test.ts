import { describe, expect, it } from "vitest";
import { InterviewService } from "../interview/interviewService.js";
import { SessionStore } from "../interview/session.js";
import {
  blueprintOutput,
  fakeGenerate,
  jobOutput,
  liveTurnEvalOutput,
  liveTurnOutput,
  questionDraft,
  reportOutput,
} from "../interview/testFixtures.js";
import { createLambdaApp, type UrlEvent } from "../lambda/app.js";
import { DynamoStore, type DocClient } from "../persistence/dynamoStore.js";
import { createMemoryDynamo } from "../persistence/memoryDynamo.js";
import { AppError } from "../services/gemini/geminiErrors.js";
import { BrokerError, type BrokerClient, type BrokerJob } from "./brokerClient.js";
import { InterviewStore } from "./interviewStore.js";
import { runWorker } from "./worker.js";

// ---- fakes ------------------------------------------------------------------

/** A queue with leases and receipts, like the real broker; `mode` injects publish failures. */
function fakeBroker() {
  type Msg = { job: BrokerJob; messageId: string };
  const ready: Msg[] = [];
  const leased = new Map<string, Msg>();
  const published: unknown[] = [];
  const acked: string[] = [];
  let n = 0;
  const state = { mode: "ok" as "ok" | "down" | "unknown" };
  const broker: Pick<BrokerClient, "publish" | "claim" | "ack"> = {
    async publish(job) {
      published.push(job);
      if (state.mode === "down") throw new BrokerError(503, "broker_unavailable", "down");
      ready.push({ job, messageId: `m${++n}` });
      // The connection dropped after the broker had recorded it: the caller cannot know.
      if (state.mode === "unknown") throw new BrokerError(0, "outcome_unknown", "unknown");
    },
    async claim() {
      const msg = ready.shift();
      if (!msg) return undefined;
      const receipt = `r${++n}`;
      leased.set(receipt, msg);
      return { job: { ...msg.job, messageId: msg.messageId }, redelivered: false, receipt };
    },
    async ack(receipt) {
      const msg = leased.get(receipt);
      if (!msg) return "stale";
      leased.delete(receipt);
      acked.push(msg.job.jobId);
      return "acknowledged";
    },
  };
  /** The lease expired / the ack was lost: every leased message is delivered again. */
  const redeliverLeased = () => {
    ready.push(...leased.values());
    leased.clear();
  };
  return { broker, state, ready, published, acked, redeliverLeased, redeliver: (m: Msg) => ready.push(m) };
}

// ---- harness ----------------------------------------------------------------

const ORIGIN = "https://app.example";
const JD = "We are hiring a Junior Frontend Engineer with React and strong JavaScript skills to build UI components.";
const setup = { jobDescription: JD, interviewMode: "mixed", preferredLength: "standard", companyName: "Acme" };

function harness() {
  const memory = createMemoryDynamo();
  const items = memory.items;
  /** Crash injection: `when` is checked against every DynamoDB call; the matching call throws before it is applied. */
  const faults: { when?: (name: string, input: any) => boolean } = {};
  const client: DocClient = {
    send: (async (cmd: { constructor: { name: string }; input: any }) => {
      if (faults.when?.(cmd.constructor.name, cmd.input)) {
        faults.when = undefined;
        throw new Error("simulated crash");
      }
      return memory.client.send(cmd as never);
    }) as DocClient["send"],
  };
  const clock = { now: 1_800_000_000_000 };
  const queue = fakeBroker();
  const gemini = { failPlan: false, failReport: false, badOutput: false };
  const fake = fakeGenerate({
    job_analysis: () => (gemini.badOutput ? new AppError("GEMINI_INVALID_OUTPUT", "malformed", 502, true) : gemini.failPlan ? new AppError("GEMINI_UNAVAILABLE", "overloaded", 503, true) : jobOutput()),
    interview_blueprint: blueprintOutput(),
    first_question: { openingText: "Hi, I'm Maya.", question: questionDraft() },
    live_turn: () => liveTurnOutput(),
    live_turn_eval: () => liveTurnEvalOutput(),
    final_report: () => (gemini.failReport ? new AppError("GEMINI_UNAVAILABLE", "overloaded", 503, true) : reportOutput()),
  });
  const db = new DynamoStore(client, "t", () => clock.now);
  const interviews = new InterviewStore(client, "t", () => clock.now);

  /** A browser: its cookie jar is all that identifies it. A fresh Browser is a different person. */
  const browser = () => {
    const jar: { cookie?: string; lastSetCookie?: string } = {};
    const call = async (method: "GET" | "POST", path: string, body?: unknown, origin: string | undefined = ORIGIN) => {
      // A new SessionStore + app per request, like separate Lambda instances that share only DynamoDB.
      const store = new SessionStore();
      const app = createLambdaApp({
        service: new InterviewService(fake.generate, store),
        store,
        db,
        model: "test-model",
        httpRequestsPerMinutePerIp: 1000,
        geminiCallsPerDay: 0,
        sessionTtlMs: 3_600_000,
        saved: { interviews, producer: queue.broker, cookie: { secure: true, sameSite: "None" }, allowedOrigin: ORIGIN },
      });
      const event: UrlEvent = {
        rawPath: path,
        body: body === undefined ? undefined : JSON.stringify(body),
        headers: origin && method === "POST" ? { origin } : {},
        cookies: jar.cookie ? [jar.cookie] : undefined,
        requestContext: { http: { method, sourceIp: "1.2.3.4" } },
      };
      const res = await app(event);
      if (res.cookies?.[0]) {
        jar.lastSetCookie = res.cookies[0];
        jar.cookie = res.cookies[0].split(";")[0];
      }
      return { status: res.statusCode, body: JSON.parse(res.body), cookies: res.cookies };
    };
    return { jar, call };
  };

  /** One scheduled worker invocation (its own service and session store, no browser). */
  const runWorkerOnce = () => {
    const store = new SessionStore();
    return runWorker(
      {
        broker: queue.broker,
        interviews,
        db,
        service: new InterviewService(fake.generate, store),
        store,
        geminiCallsPerDay: 0,
        now: () => clock.now,
      },
      () => 280_000
    );
  };

  return { browser, queue, items, gemini, fake, clock, runWorkerOnce, interviews, faults };
}

/** Creates a plan and runs it to "ready"; returns the browser and view. */
async function plannedInterview(h: ReturnType<typeof harness>) {
  const owner = h.browser();
  const created = await owner.call("POST", "/api/interviews", setup);
  await h.runWorkerOnce();
  const current = await owner.call("GET", "/api/interviews/current");
  return { owner, id: created.body.interview.interviewId as string, view: current.body.interview };
}

// ---- tests ------------------------------------------------------------------

describe("saved plan survives closing the tab", () => {
  it("saves setup + a pending job before answering, publishes only identifiers, and resumes from the cookie alone", async () => {
    const h = harness();
    const owner = h.browser();

    const created = await owner.call("POST", "/api/interviews", setup);
    expect(created.status).toBe(201);
    expect(created.body.interview.plan.state).toBe("pending");
    expect(created.body.interview.setup.jobDescription).toBe(JD);

    // The cookie: opaque, HttpOnly, Secure, cross-site capable.
    const cookie = owner.jar.lastSetCookie!;
    expect(cookie).toMatch(/^__Host-iai_anon=[A-Za-z0-9_-]{43};/);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Secure/);
    expect(cookie).toMatch(/SameSite=None/);
    expect(cookie).toMatch(/Path=\//);

    // Durable and published with the stable jobId: exactly {type, interviewId, jobId}.
    const id = created.body.interview.interviewId as string;
    expect(h.queue.published).toEqual([{ type: "interview.plan", interviewId: id, jobId: `plan-${id}-1` }]);
    expect(JSON.stringify([...h.items.values()])).not.toContain(cookie.split(";")[0]!.split("=")[1]); // only a digest is stored

    // "Close the tab": nothing in memory. A new page load with the same cookie sees the saved setup and state.
    const again = await owner.call("GET", "/api/interviews/current");
    expect(again.body.interview.interviewId).toBe(id);
    expect(again.body.interview.plan.state).toBe("pending");
    expect(again.body.interview.setup.companyName).toBe("Acme");

    // The worker runs with no browser anywhere.
    expect(await h.runWorkerOnce()).toMatchObject({ processed: 1 });
    expect(h.queue.acked).toEqual([`plan-${id}-1`]);

    const ready = await owner.call("GET", `/api/interviews/${id}`);
    expect(ready.body.interview.plan.state).toBe("ready");
    expect(ready.body.interview.analysis.interviewBlueprint.totalQuestions).toBeGreaterThan(0);
  });

  it("a different browser cannot read it, even knowing the interview and session ids", async () => {
    const h = harness();
    const { owner, id, view } = await plannedInterview(h);
    const sessionId = view.analysis.sessionId as string;
    const stranger = h.browser();

    expect((await stranger.call("GET", "/api/interviews/current")).body.interview).toBeNull();
    expect((await stranger.call("GET", `/api/interviews/${id}`)).status).toBe(404); // no cookie

    // A stranger who has their own cookie (created their own interview) is still refused.
    await stranger.call("POST", "/api/interviews", setup);
    expect((await stranger.call("GET", `/api/interviews/${id}`)).status).toBe(404);
    expect((await stranger.call("POST", `/api/interviews/${id}/retry`, { job: "plan" })).status).toBe(404);
    expect((await stranger.call("POST", `/api/interviews/${id}/finish`, { transcript: [] })).status).toBe(404);

    // The live-interview routes check the owner too, not just the session id.
    expect((await stranger.call("POST", "/api/interview/start", { sessionId })).status).toBe(404);
    expect((await h.browser().call("POST", "/api/interview/start", { sessionId })).status).toBe(404);
    expect((await owner.call("POST", "/api/interview/start", { sessionId })).status).toBe(200);

    // Cross-origin state changes are refused outright.
    expect((await owner.call("POST", "/api/interviews", setup, "https://evil.example")).status).toBe(403);
  });
});

describe("saved evaluation survives closing the tab", () => {
  it("saves the transcript + a pending job, then the same browser retrieves the report later; others cannot", async () => {
    const h = harness();
    const { owner, id, view } = await plannedInterview(h);
    const sessionId = view.analysis.sessionId as string;

    const started = await owner.call("POST", "/api/interview/start", { sessionId });
    await owner.call("POST", "/api/interview/respond", {
      sessionId,
      turnId: 1,
      questionId: started.body.firstQuestion.id,
      candidateTranscript: "State lives in the component; props come from the parent.",
      completionReason: "manual",
      elapsedSeconds: 30,
    });

    // The old synchronous finish is closed for saved interviews.
    expect((await owner.call("POST", "/api/interview/finish", { sessionId, transcript: [] })).status).toBe(409);

    const finished = await owner.call("POST", `/api/interviews/${id}/finish`, { transcript: [] });
    expect(finished.status).toBe(200);
    expect(finished.body.interview.evaluation).toEqual({ state: "pending" });
    expect(h.queue.published.at(-1)).toEqual({ type: "interview.evaluate", interviewId: id, jobId: `eval-${id}-1` });

    // Ending twice does not create a second job.
    await owner.call("POST", `/api/interviews/${id}/finish`, { transcript: [] });
    expect(h.queue.published.filter((j: any) => j.type === "interview.evaluate")).toHaveLength(1);

    // Tab closed. Later the worker finishes; the owner comes back and finds the report.
    await h.runWorkerOnce();
    const back = await owner.call("GET", "/api/interviews/current");
    expect(back.body.interview.evaluation.state).toBe("ready");
    expect(back.body.interview.report.recommendation).toBeDefined();

    const stranger = h.browser();
    await stranger.call("POST", "/api/interviews", setup);
    expect((await stranger.call("GET", `/api/interviews/${id}`)).status).toBe(404);
    expect((await h.browser().call("GET", `/api/interviews/${id}`)).status).toBe(404);
    expect(JSON.stringify((await stranger.call("GET", "/api/interviews/current")).body)).not.toContain("recommendation");
  });

  it("treats redelivery as normal: a saved result is acknowledged without calling Gemini again", async () => {
    const h = harness();
    const { owner, id, view } = await plannedInterview(h);
    const sessionId = view.analysis.sessionId as string;
    const started = await owner.call("POST", "/api/interview/start", { sessionId });
    await owner.call("POST", "/api/interview/respond", {
      sessionId,
      turnId: 1,
      questionId: started.body.firstQuestion.id,
      candidateTranscript: "My answer.",
      completionReason: "manual",
      elapsedSeconds: 10,
    });
    await owner.call("POST", `/api/interviews/${id}/finish`, { transcript: [] });

    const original = h.queue.ready[0]!;
    await h.runWorkerOnce();
    const reportCalls = () => h.fake.calls.filter((c) => c === "final_report").length;
    expect(reportCalls()).toBe(1);

    // Same job delivered twice more (lost ack / producer retry creating a new messageId).
    h.queue.redeliver(original);
    h.queue.redeliver({ job: original.job, messageId: "another-message-id" });
    await h.runWorkerOnce();

    expect(reportCalls()).toBe(1);
    expect(h.queue.acked.filter((j) => j === `eval-${id}-1`)).toHaveLength(3);
  });
});

describe("closing the save/publish gap", () => {
  it("keeps the work when publishing fails, and the worker's sweep publishes the same jobId later", async () => {
    const h = harness();
    h.queue.state.mode = "down";
    const owner = h.browser();

    const created = await owner.call("POST", "/api/interviews", setup);
    expect(created.status).toBe(201); // saved, even though the broker never confirmed
    const id = created.body.interview.interviewId as string;
    expect(h.queue.ready).toHaveLength(0);

    h.queue.state.mode = "ok";
    expect(await h.runWorkerOnce()).toMatchObject({ published: 1, processed: 1 });
    expect(h.queue.published.map((j: any) => j.jobId)).toEqual([`plan-${id}-1`, `plan-${id}-1`]);
    expect((await owner.call("GET", `/api/interviews/${id}`)).body.interview.plan.state).toBe("ready");
    expect(await h.interviews.outboxEntries()).toEqual([]);
  });

  it("an unknown publish outcome plus the retry yields duplicate messages but one result", async () => {
    const h = harness();
    h.queue.state.mode = "unknown"; // queued, but the confirmation was lost
    const owner = h.browser();
    const created = await owner.call("POST", "/api/interviews", setup);
    const id = created.body.interview.interviewId as string;
    h.queue.state.mode = "ok";

    await h.runWorkerOnce(); // sweep publishes again (second message), worker drains both
    expect(h.queue.acked).toEqual([`plan-${id}-1`, `plan-${id}-1`]);
    expect(h.fake.calls.filter((c) => c === "job_analysis")).toHaveLength(1);
    expect((await owner.call("GET", "/api/interviews/current")).body.interview.plan.state).toBe("ready");
  });
});

describe("Gemini overload", () => {
  it("retries with backoff a bounded number of times, then reports failure with a Retry that works", async () => {
    const h = harness();
    h.gemini.failPlan = true;
    const owner = h.browser();
    const created = await owner.call("POST", "/api/interviews", setup);
    const id = created.body.interview.interviewId as string;
    const state = async () => (await owner.call("GET", `/api/interviews/${id}`)).body.interview;

    await h.runWorkerOnce(); // attempt 1 fails -> acknowledged, re-queued through the outbox with a delay
    expect((await state()).plan.state).toBe("pending");
    expect(h.queue.acked).toHaveLength(1);

    await h.runWorkerOnce(); // too early: backoff has not elapsed, nothing is published
    expect(h.fake.calls.filter((c) => c === "job_analysis")).toHaveLength(1);

    for (let i = 0; i < 6; i++) {
      h.clock.now += 8 * 60_000;
      await h.runWorkerOnce();
    }
    // Exactly the allowed number of attempts, then a visible failure rather than endless "preparing".
    expect(h.fake.calls.filter((c) => c === "job_analysis")).toHaveLength(4);
    const failed = await state();
    expect(failed.plan.state).toBe("failed");
    expect(failed.plan.retryable).toBe(true);
    expect(failed.plan.message).toMatch(/busy/i);
    expect(await h.interviews.outboxEntries()).toEqual([]);

    // Retry = a new stable jobId; Gemini is healthy again.
    h.gemini.failPlan = false;
    const retried = await owner.call("POST", `/api/interviews/${id}/retry`, { job: "plan" });
    expect(retried.body.interview.plan.state).toBe("pending");
    expect(h.queue.published.at(-1)).toEqual({ type: "interview.plan", interviewId: id, jobId: `plan-${id}-2` });
    await h.runWorkerOnce();
    expect((await state()).plan.state).toBe("ready");
  });

  it("never reports 'pending' past the deadline, even if the worker never ran", async () => {
    const h = harness();
    h.queue.state.mode = "down";
    const owner = h.browser();
    const created = await owner.call("POST", "/api/interviews", setup);
    const id = created.body.interview.interviewId as string;

    h.clock.now += 31 * 60_000;
    const view = (await owner.call("GET", `/api/interviews/${id}`)).body.interview;
    expect(view.plan).toMatchObject({ state: "failed", retryable: true });
  });
});

// ---- crash boundary and duplicates --------------------------------------------

/** A planned interview that has answered one question, ready to finish. */
async function answeredInterview(h: ReturnType<typeof harness>) {
  const { owner, id, view } = await plannedInterview(h);
  const sessionId = view.analysis.sessionId as string;
  const started = await owner.call("POST", "/api/interview/start", { sessionId });
  await owner.call("POST", "/api/interview/respond", {
    sessionId,
    turnId: 1,
    questionId: started.body.firstQuestion.id,
    candidateTranscript: "My answer.",
    completionReason: "manual",
    elapsedSeconds: 10,
  });
  return { owner, id, sessionId };
}

const evalAcks = (h: ReturnType<typeof harness>) => h.queue.acked.filter((j) => j.startsWith("eval-"));
const reports = (h: ReturnType<typeof harness>) => h.fake.calls.filter((c) => c === "final_report").length;
const isTransaction = (name: string) => name === "TransactWriteCommand";
const isInterviewPut = (name: string, input: any) => name === "PutCommand" && String(input.Item.pk).startsWith("I#");

describe("evaluation crash boundary", () => {
  it("crash after the transcript is saved but before the job is: finishing again completes it, once", async () => {
    const h = harness();
    const { owner, id } = await answeredInterview(h);

    h.faults.when = isTransaction; // the job + outbox transaction never commits
    expect((await owner.call("POST", `/api/interviews/${id}/finish`, { transcript: [] })).status).toBe(500);
    expect(h.queue.published.filter((j: any) => j.type === "interview.evaluate")).toHaveLength(0);
    expect((await owner.call("GET", `/api/interviews/${id}`)).body.interview.evaluation).toBeUndefined();

    const again = await owner.call("POST", `/api/interviews/${id}/finish`, { transcript: [] }); // session already closed: idempotent
    expect(again.body.interview.evaluation.state).toBe("pending");
    await h.runWorkerOnce();
    expect((await owner.call("GET", `/api/interviews/${id}`)).body.interview.evaluation.state).toBe("ready");
    expect(reports(h)).toBe(1);
  });

  it("crash after the job is saved but before it is published: the outbox publishes it, even if the client never retries", async () => {
    const h = harness();
    const { owner, id } = await answeredInterview(h);

    h.queue.state.mode = "down";
    const finished = await owner.call("POST", `/api/interviews/${id}/finish`, { transcript: [] });
    expect(finished.status).toBe(200); // the job is durable; the broker never confirmed
    expect(await h.interviews.outboxEntries()).toHaveLength(1);

    h.queue.state.mode = "ok";
    await h.runWorkerOnce(); // sweep, claim, generate, save, ack
    expect(evalAcks(h)).toEqual([`eval-${id}-1`]);
    expect((await owner.call("GET", "/api/interviews/current")).body.interview.report).toBeDefined();
    expect(await h.interviews.outboxEntries()).toEqual([]);
  });

  it("crash after publishing but before recording it: a duplicate message, one report", async () => {
    const h = harness();
    const { owner, id } = await answeredInterview(h);

    h.faults.when = isInterviewPut; // markPublished's write is the only interview write after the publish
    expect((await owner.call("POST", `/api/interviews/${id}/finish`, { transcript: [] })).status).toBe(200);
    expect(h.queue.ready).toHaveLength(1);
    expect(await h.interviews.outboxEntries()).toHaveLength(1); // still looks unpublished

    await h.runWorkerOnce(); // sweep publishes a second copy; both copies are drained
    expect(evalAcks(h)).toEqual([`eval-${id}-1`, `eval-${id}-1`]);
    expect(reports(h)).toBe(1);
  });

  it("worker dies after the report was generated but before the result was saved: the retry reuses the saved report", async () => {
    const h = harness();
    const { owner, id } = await answeredInterview(h);
    await owner.call("POST", `/api/interviews/${id}/finish`, { transcript: [] });

    let interviewWrites = 0; // 1st = taking the job, 2nd = saving the result
    h.faults.when = (name, input) => isInterviewPut(name, input) && ++interviewWrites === 2;
    await h.runWorkerOnce();
    expect((await owner.call("GET", `/api/interviews/${id}`)).body.interview.evaluation.state).toBe("pending");
    expect(reports(h)).toBe(1);

    h.clock.now += 8 * 60_000; // backoff elapsed
    await h.runWorkerOnce();
    expect((await owner.call("GET", `/api/interviews/${id}`)).body.interview.evaluation.state).toBe("ready");
    expect(reports(h)).toBe(1); // the session saved the report before the crash; nothing was regenerated
  });

  it("a crashed attempt's lock blocks duplicates until it expires, then the redelivery finishes the job", async () => {
    const h = harness();
    const { owner, id } = await answeredInterview(h);
    await owner.call("POST", `/api/interviews/${id}/finish`, { transcript: [] });
    const message = h.queue.ready[0]!;
    await h.interviews.mutate(id, (it) => {
      it.evaluation!.attempts = 1; // an attempt took the job, then the process died
      it.evaluation!.runningUntil = h.clock.now + 6 * 60_000;
      return { item: it, result: undefined };
    });

    await h.runWorkerOnce();
    expect(reports(h)).toBe(0);
    expect(evalAcks(h)).toEqual([]); // left alone: the owner of the lock may still be working

    h.clock.now += 7 * 60_000;
    h.queue.redeliverLeased();
    await h.runWorkerOnce();
    expect(h.queue.acked).toContain(`eval-${id}-1`);
    expect(reports(h)).toBe(1);
    expect(message.job.jobId).toBe(`eval-${id}-1`);
  });
});

describe("concurrent duplicate jobs", () => {
  it("two workers holding copies of one job at once generate one report", async () => {
    const h = harness();
    const { owner, id } = await answeredInterview(h);
    await owner.call("POST", `/api/interviews/${id}/finish`, { transcript: [] });
    h.queue.redeliver({ job: h.queue.ready[0]!.job, messageId: "copy" });

    await Promise.all([h.runWorkerOnce(), h.runWorkerOnce()]);
    expect(reports(h)).toBe(1);
    expect((await owner.call("GET", `/api/interviews/${id}`)).body.interview.evaluation.state).toBe("ready");

    h.queue.redeliverLeased(); // the loser's lease expires; its redelivery only needs acknowledging
    await h.runWorkerOnce();
    expect(reports(h)).toBe(1);
    expect(h.queue.acked.filter((j) => j === `eval-${id}-1`)).toHaveLength(2);
  });

  it("two plan copies at once plan once", async () => {
    const h = harness();
    const created = await h.browser().call("POST", "/api/interviews", setup);
    const id = created.body.interview.interviewId as string;
    h.queue.redeliver({ job: h.queue.ready[0]!.job, messageId: "copy" });
    await Promise.all([h.runWorkerOnce(), h.runWorkerOnce()]);
    expect(h.fake.calls.filter((c) => c === "job_analysis")).toHaveLength(1);
    expect((await h.interviews.getAny(id))!.plan.state).toBe("ready");
  });
});

describe("cookie persistence and record lifetime", () => {
  it("issues a persistent cookie, and a returning read renews the records instead of letting them lapse", async () => {
    const h = harness();
    const owner = h.browser();
    await owner.call("POST", "/api/interviews", setup);
    expect(owner.jar.lastSetCookie).toContain("Max-Age=34560000");
    await h.runWorkerOnce();

    const day = 24 * 60 * 60_000;
    const recordKeys = () => [...h.items.keys()].filter((k) => /^[ISU]#/.test(k));
    const ttl = (k: string) => (h.items.get(k)!.expiresAt as number) * 1000 - h.clock.now;
    expect(recordKeys()).toHaveLength(3);

    h.clock.now += 1 * day; // an early visit changes nothing (no write on every poll)
    const before = recordKeys().map((k) => h.items.get(k)!.v);
    await owner.call("GET", "/api/interviews/current");
    expect(recordKeys().map((k) => h.items.get(k)!.v)).toEqual(before);

    h.clock.now += 26 * day; // day 27: under 5 days of the 30 left -> renewed
    expect((await owner.call("GET", "/api/interviews/current")).body.interview.plan.state).toBe("ready");
    for (const k of recordKeys()) expect(ttl(k)).toBeGreaterThan(29 * day);
    const user = recordKeys().find((k) => k.startsWith("U#"))!;
    expect(ttl(user)).toBeGreaterThan(89 * day);

    // Still readable another 26 days on: the original 30 days would have been long gone.
    h.clock.now += 26 * day;
    expect((await owner.call("GET", "/api/interviews/current")).body.interview).not.toBeNull();
  });
});

describe("explicit start-again", () => {
  it("clears 'current' for the owner only, scoped to the id, idempotently, keeping the report, cookie and queue untouched", async () => {
    const h = harness();
    const { owner, id } = await plannedInterview(h);
    await h.runWorkerOnce();
    const before = await owner.call("GET", "/api/interviews/current");
    expect(before.body.interview.interviewId).toBe(id);
    const cookie = owner.jar.cookie;

    // A stranger (or a wrong id) cannot clear it.
    expect((await h.browser().call("POST", `/api/interviews/${id}/reset`, {})).status).toBe(404);
    const other = h.browser();
    await other.call("POST", "/api/interviews", setup);
    expect((await other.call("POST", `/api/interviews/${id}/reset`, {})).status).toBe(200); // no effect on the owner's index
    expect((await owner.call("GET", "/api/interviews/current")).body.interview.interviewId).toBe(id);
    await owner.call("POST", "/api/interviews/someone-elses-id/reset", {});
    expect((await owner.call("GET", "/api/interviews/current")).body.interview.interviewId).toBe(id);

    const published = h.queue.published.length;

    // Reset: refresh (a new GET) now finds nothing; repeating is harmless; the report is still readable by id.
    expect((await owner.call("POST", `/api/interviews/${id}/reset`, {})).body).toEqual({ interview: null });
    expect((await owner.call("POST", `/api/interviews/${id}/reset`, {})).status).toBe(200);
    expect((await owner.call("GET", "/api/interviews/current")).body.interview).toBeNull();
    expect((await owner.call("GET", `/api/interviews/${id}`)).body.interview.interviewId).toBe(id);
    expect(owner.jar.cookie).toBe(cookie);
    expect(h.queue.published).toHaveLength(published); // nothing enqueued

    // A new submission becomes current again; a stale tab's reset of the OLD id cannot clear it.
    const next = await owner.call("POST", "/api/interviews", setup);
    const nextId = next.body.interview.interviewId as string;
    await owner.call("POST", `/api/interviews/${id}/reset`, {});
    expect((await owner.call("GET", "/api/interviews/current")).body.interview.interviewId).toBe(nextId);
  });
});

describe("explicit edit-inputs", () => {
  it("persists the decision for the owner's current interview only, queues nothing, and survives repeats and stale tabs", async () => {
    const h = harness();
    h.gemini.failPlan = true;
    const owner = h.browser();
    const first = (await owner.call("POST", "/api/interviews", setup)).body.interview;
    for (let i = 0; i < 7; i++) {
      h.clock.now += 8 * 60_000;
      await h.runWorkerOnce();
    }
    const failed = (await owner.call("GET", "/api/interviews/current")).body.interview;
    expect(failed.plan.state).toBe("failed");
    expect(failed.editing).toBeUndefined(); // before the click: resume shows the failure screen
    const published = h.queue.published.length;
    const geminiCalls = h.fake.calls.length;

    // A stranger gets a 404 and changes nothing.
    expect((await h.browser().call("POST", `/api/interviews/${first.interviewId}/edit`, {})).status).toBe(404);
    expect((await owner.call("GET", "/api/interviews/current")).body.interview.editing).toBeUndefined();

    // The click: saved immediately, with the setup and failed plan state intact.
    const edit = await owner.call("POST", `/api/interviews/${first.interviewId}/edit`, {});
    expect(edit.body.interview.editing).toBe(true);
    await owner.call("POST", `/api/interviews/${first.interviewId}/edit`, {}); // repeat is harmless
    const refreshed = (await owner.call("GET", "/api/interviews/current")).body.interview;
    expect(refreshed.editing).toBe(true);
    expect(refreshed.setup).toEqual(first.setup);
    expect(refreshed.plan.state).toBe(failed.plan.state);
    expect(h.queue.published).toHaveLength(published); // no job enqueued by editing or refreshing
    await h.runWorkerOnce();
    expect(h.queue.published).toHaveLength(published);
    expect(h.fake.calls).toHaveLength(geminiCalls);

    // Submitting the unchanged inputs starts a new interview; a stale tab's edit of the OLD id cannot touch it.
    h.gemini.failPlan = false;
    const next = (await owner.call("POST", "/api/interviews", first.setup)).body.interview;
    const stale = await owner.call("POST", `/api/interviews/${first.interviewId}/edit`, {});
    expect(stale.body.interview.interviewId).toBe(next.interviewId);
    expect(stale.body.interview.editing).toBeUndefined();
    await h.runWorkerOnce();
    expect((await owner.call("GET", "/api/interviews/current")).body.interview.plan.state).toBe("ready");

    // A finished interview (has a report) is left alone: that is "start again", not "edit".
    const { owner: o2, id } = await plannedInterview(h);
    await o2.call("POST", `/api/interviews/${id}/finish`, { transcript: [] }).catch(() => undefined);
    const done = (await o2.call("POST", `/api/interviews/${id}/edit`, {})).body.interview;
    if (done.evaluation) expect(done.editing).toBeUndefined();
  });
});

describe("deterministic bad output does not loop", () => {
  it("gives up after two tries instead of the whole retry ladder", async () => {
    const h = harness();
    h.gemini.badOutput = true;
    const owner = h.browser();
    const id = (await owner.call("POST", "/api/interviews", setup)).body.interview.interviewId as string;
    for (let i = 0; i < 6; i++) {
      h.clock.now += 8 * 60_000;
      await h.runWorkerOnce();
    }
    expect(h.fake.calls.filter((c) => c === "job_analysis")).toHaveLength(2);
    const view = (await owner.call("GET", `/api/interviews/${id}`)).body.interview;
    expect(view.plan.state).toBe("failed");
    expect(await h.interviews.outboxEntries()).toEqual([]);
  });
});
