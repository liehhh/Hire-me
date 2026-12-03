import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import express, { type Express } from "express";
import { config, LIMITS } from "./config.js";
import { InterviewService } from "./interview/interviewService.js";
import { SessionStore } from "./interview/session.js";
import { createBrokerClient } from "./jobs/brokerClient.js";
import { InterviewStore } from "./jobs/interviewStore.js";
import { createLocalBroker } from "./jobs/localBroker.js";
import { runWorker } from "./jobs/worker.js";
import { createLambdaApp, type UrlEvent } from "./lambda/app.js";
import { DynamoStore } from "./persistence/dynamoStore.js";
import { createMemoryDynamo } from "./persistence/memoryDynamo.js";
import { generateStructured, type GenerateStructured } from "./services/gemini/geminiClient.js";

/**
 * `npm run dev` serves /api/interview and /api/interviews through the very same handler as the Lambda
 * (createLambdaApp), so local behaviour (cookies, ownership checks, saved interviews, queue-backed planning
 * and reports) is production behaviour. Only the plumbing differs:
 *   - storage: real DynamoDB when TABLE_NAME is set (and AWS credentials exist), otherwise in memory;
 *   - broker: the hosted one when INTERVIEWER_BROKER_URL + both tokens are set, otherwise an in-process queue;
 *   - worker: an in-process loop here, a scheduled Lambda in AWS.
 */
export function mountSavedInterviewApi(app: Express, generate: GenerateStructured = generateStructured) {
  const table = process.env.TABLE_NAME;
  const doc = table ? DynamoDBDocumentClient.from(new DynamoDBClient({})) : createMemoryDynamo().client;
  const tableName = table ?? "InterviewerAI";

  const { INTERVIEWER_BROKER_URL: url, INTERVIEWER_PRODUCER_TOKEN: producerToken, INTERVIEWER_WORKER_TOKEN: workerToken } = process.env;
  const hosted = url && producerToken && workerToken;
  const broker = hosted ? createBrokerClient({ baseUrl: url, producerToken, workerToken }) : createLocalBroker();
  console.log(
    `[dev] saved interviews: ${table ? `DynamoDB table ${table}` : "in-memory storage (lost on restart)"}, ` +
      `${hosted ? `broker ${new URL(url).origin}` : "in-process broker"}`
  );

  const db = new DynamoStore(doc, tableName);
  const interviews = new InterviewStore(doc, tableName);

  const store = new SessionStore();
  store.startSweeper();
  const lambda = createLambdaApp({
    service: new InterviewService(generate, store),
    store,
    db,
    model: config.geminiModel,
    httpRequestsPerMinutePerIp: LIMITS.httpRequestsPerMinutePerIp,
    geminiCallsPerDay: config.geminiRequestsPerDay,
    sessionTtlMs: LIMITS.finishedSessionTtlMs,
    saved: {
      interviews,
      producer: broker,
      // localhost:5173 -> localhost:4001 is one site, so Lax works and plain http is fine.
      cookie: { secure: false, sameSite: "Lax" },
      allowedOrigin: config.clientOrigin,
    },
  });

  // Express -> Function URL event (payload v2) -> the Lambda handler -> Express.
  app.use(["/api/interview", "/api/interviews"], express.text({ type: () => true, limit: "512kb" }), async (req, res) => {
    const headers: Record<string, string | undefined> = {};
    for (const [name, value] of Object.entries(req.headers)) headers[name] = Array.isArray(value) ? value.join(", ") : value;
    const event: UrlEvent = {
      rawPath: `${req.baseUrl}${req.path}`,
      body: typeof req.body === "string" && req.body ? req.body : undefined,
      headers,
      requestContext: { http: { method: req.method, sourceIp: req.ip } },
    };
    const out = await lambda(event);
    for (const [name, value] of Object.entries(out.headers)) res.setHeader(name, value);
    for (const cookie of out.cookies ?? []) res.append("Set-Cookie", cookie);
    res.status(out.statusCode).send(out.body);
  });

  // The scheduled worker, in-process.
  const workerStore = new SessionStore();
  const deps = {
    broker,
    interviews,
    db,
    service: new InterviewService(generate, workerStore),
    store: workerStore,
    geminiCallsPerDay: config.geminiRequestsPerDay,
  };
  let running = false;
  setInterval(() => {
    if (running) return;
    running = true;
    runWorker(deps, () => 10 * 60_000)
      .catch((err) => console.error("[dev] worker run failed:", err))
      .finally(() => {
        running = false;
      });
  }, 2_000).unref();
}
