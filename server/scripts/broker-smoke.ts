// One end-to-end run against the REAL hosted broker with synthetic interview data (and real Gemini calls, a few).
// Storage is in memory, so nothing touches DynamoDB or your deployment. Run from the server folder:
//   npm run smoke:broker
// Needs INTERVIEWER_BROKER_URL, INTERVIEWER_PRODUCER_TOKEN, INTERVIEWER_WORKER_TOKEN in the environment and
// GEMINI_API_KEY (server/.env is read). Prints states and counts only: never tokens, receipts or transcripts.
import { config, LIMITS } from "../src/config.js";
import { InterviewService } from "../src/interview/interviewService.js";
import { SessionStore } from "../src/interview/session.js";
import { createBrokerClient, type BrokerClient } from "../src/jobs/brokerClient.js";
import { InterviewStore } from "../src/jobs/interviewStore.js";
import { runWorker } from "../src/jobs/worker.js";
import { createLambdaApp } from "../src/lambda/app.js";
import { DynamoStore } from "../src/persistence/dynamoStore.js";
import { createMemoryDynamo } from "../src/persistence/memoryDynamo.js";
import { generateStructured as realGemini } from "../src/services/gemini/geminiClient.js";

const { INTERVIEWER_BROKER_URL: url, INTERVIEWER_PRODUCER_TOKEN: producerToken, INTERVIEWER_WORKER_TOKEN: workerToken } = process.env;
// SMOKE_OFFLINE_GEMINI=1 swaps Gemini for canned answers: it checks the broker plumbing and this script, nothing else.
const offline = process.env.SMOKE_OFFLINE_GEMINI === "1";
if (!url || !producerToken || !workerToken || (!offline && !config.geminiApiKey)) {
  console.error("Set INTERVIEWER_BROKER_URL, INTERVIEWER_PRODUCER_TOKEN, INTERVIEWER_WORKER_TOKEN and GEMINI_API_KEY first.");
  process.exit(2);
}
const generateStructured = offline
  ? (await import("../src/interview/testFixtures.js")).offlineGenerate()
  : realGemini;

const hosted = createBrokerClient({ baseUrl: url, producerToken, workerToken });
const mine = new Set<string>(); // interview ids created by this run
let foreign = 0;

/**
 * The queue may hold jobs that are not ours. Those are never acknowledged or processed: they are left
 * leased, and the broker hands them back to their real worker when the lease expires.
 */
const broker: Pick<BrokerClient, "publish" | "claim" | "ack"> = {
  publish: (job) => hosted.publish(job),
  ack: (receipt) => hosted.ack(receipt),
  async claim() {
    for (let i = 0; i < 8; i++) {
      const claimed = await hosted.claim();
      if (!claimed) return undefined;
      if (mine.has(claimed.job.interviewId)) return claimed;
      foreign++;
    }
    return undefined;
  },
};

const { client } = createMemoryDynamo();
const db = new DynamoStore(client, "smoke");
const interviews = new InterviewStore(client, "smoke");
const store = new SessionStore();
const service = new InterviewService(generateStructured, store);
const workerStore = new SessionStore();
const workerDeps = {
  broker,
  interviews,
  db,
  service: new InterviewService(generateStructured, workerStore),
  store: workerStore,
  geminiCallsPerDay: 0,
};

const ORIGIN = "https://smoke.local";
const app = createLambdaApp({
  service,
  store,
  db,
  model: config.geminiModel,
  httpRequestsPerMinutePerIp: 1000,
  geminiCallsPerDay: 0,
  sessionTtlMs: LIMITS.finishedSessionTtlMs,
  saved: { interviews, producer: broker, cookie: { secure: true, sameSite: "None" }, allowedOrigin: ORIGIN },
});

function browser() {
  let cookie: string | undefined;
  return async (method: "GET" | "POST", path: string, body?: unknown) => {
    const res = await app({
      rawPath: path,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: method === "POST" ? { origin: ORIGIN } : {},
      cookies: cookie ? [cookie] : undefined,
      requestContext: { http: { method, sourceIp: "127.0.0.1" } },
    });
    if (res.cookies?.[0]) cookie = res.cookies[0].split(";")[0];
    return { status: res.statusCode, body: JSON.parse(res.body) };
  };
}

const step = (msg: string) => console.log(`\n== ${msg}`);
const check = (ok: boolean, msg: string) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${msg}`);
  if (!ok) process.exitCode = 1;
};

async function until<T>(what: string, read: () => Promise<T>, done: (v: T) => boolean, timeoutMs = 6 * 60_000): Promise<T> {
  const stop = Date.now() + timeoutMs;
  for (;;) {
    const { processed, published } = await runWorker(workerDeps, () => 10 * 60_000);
    const v = await read();
    if (done(v)) return v;
    if (Date.now() > stop) throw new Error(`timed out waiting for ${what}`);
    process.stdout.write(`.. waiting for ${what} (processed ${processed}, re-published ${published}, foreign jobs skipped ${foreign})\n`);
    await new Promise((r) => setTimeout(r, 4_000));
  }
}

const JD = `Synthetic posting for a smoke test. We are hiring a Junior Frontend Engineer to build accessible React user
interfaces in TypeScript. Responsibilities: implement components from designs, write unit tests, review pull
requests, and work with designers. Requirements: React, TypeScript, HTML/CSS, Git, good communication.`;

const person = browser();
const stranger = browser();

step("1. Plan: save + publish to the real broker");
const created = await person("POST", "/api/interviews", { jobDescription: JD, interviewMode: "technical", preferredLength: "short" });
check(created.status === 201, "POST /api/interviews saved the setup (201)");
const id = created.body.interview.interviewId as string;
mine.add(id);
const afterPublish = await interviews.getAny(id);
check(afterPublish?.plan.needsPublish === false, "the broker confirmed the publish (201, durable) and it was recorded");

step("2. Worker: claim, plan with Gemini, save, acknowledge");
const planned = await until("the plan", async () => (await person("GET", `/api/interviews/${id}`)).body.interview, (v) => v.plan.state !== "pending");
check(planned.plan.state === "ready", `plan state = ${planned.plan.state}`);
check((await stranger("GET", `/api/interviews/${id}`)).status === 404, "another browser cannot read the plan (404)");

step("3. A short synthetic interview, then finish");
const sessionId = planned.analysis.sessionId as string;
let turn = (await person("POST", "/api/interview/start", { sessionId })).body;
for (const answer of [
  "I built a React dashboard in TypeScript with a typed API client, and I wrote unit tests for the components.",
  "When a review disagreed with my approach I wrote a small prototype of both, shared the trade-offs, and we picked the simpler one.",
]) {
  const res = (
    await person("POST", "/api/interview/respond", {
      sessionId,
      turnId: turn.turnId ?? turn.nextTurnId,
      questionId: (turn.firstQuestion ?? turn.nextQuestion).id,
      candidateTranscript: answer,
      completionReason: "typed",
      elapsedSeconds: 20,
    })
  ).body;
  if (!res.nextQuestion) break;
  turn = res;
}
const finished = await person("POST", `/api/interviews/${id}/finish`, { transcript: [] });
check(finished.status === 200 && finished.body.interview.evaluation.state === "pending", "transcript + pending evaluation saved before success");
check((await interviews.getAny(id))?.evaluation?.needsPublish === false, "the evaluate job was confirmed by the broker");

step("4. Worker: evaluate, save, acknowledge; owner retrieves it later");
const evaluated = await until("the report", async () => (await person("GET", "/api/interviews/current")).body.interview, (v) => v.evaluation?.state !== "pending");
check(evaluated.evaluation?.state === "ready" && Boolean(evaluated.report), `evaluation state = ${evaluated.evaluation?.state}`);
check((await stranger("GET", `/api/interviews/${id}`)).status === 404, "another browser cannot read the report (404)");
check((await stranger("GET", "/api/interviews/current")).body.interview === null, "another browser has no current interview");

step("5. Nothing left behind");
check((await interviews.outboxEntries()).length === 0, "outbox is empty");
const leftover = await hosted.claim();
check(!leftover || !mine.has(leftover.job.interviewId), "no job of this run is left in the broker queue");
console.log(`\nDone. Foreign jobs seen and left untouched: ${foreign}.`);
