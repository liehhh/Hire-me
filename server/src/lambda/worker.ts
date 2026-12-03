import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { loadBrokerTokens, loadGeminiKey } from "./secrets.js";

// Entry point for the scheduled worker Lambda (EventBridge, every minute). It runs without any browser:
// it claims jobs from the broker over HTTPS, calls the existing Gemini functions, saves the result in
// DynamoDB, and only then acknowledges. See server/src/jobs/worker.ts.

async function init() {
  await Promise.all([loadGeminiKey(), loadBrokerTokens({ producer: true, worker: true })]);
  const [{ config }, { generateStructured }, { InterviewService }, { SessionStore }, { DynamoStore }, { InterviewStore }, { createBrokerClient }, worker] =
    await Promise.all([
      import("../config.js"),
      import("../services/gemini/geminiClient.js"),
      import("../interview/interviewService.js"),
      import("../interview/session.js"),
      import("../persistence/dynamoStore.js"),
      import("../jobs/interviewStore.js"),
      import("../jobs/brokerClient.js"),
      import("../jobs/worker.js"),
    ]);

  const { INTERVIEWER_BROKER_URL: baseUrl, INTERVIEWER_PRODUCER_TOKEN: producerToken, INTERVIEWER_WORKER_TOKEN: workerToken } = process.env;
  if (!baseUrl || !producerToken || !workerToken) {
    throw new Error("The worker needs INTERVIEWER_BROKER_URL and both broker tokens (via SSM parameters or environment).");
  }

  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const table = process.env.TABLE_NAME ?? "InterviewerAI";
  const store = new SessionStore();
  return {
    deps: {
      broker: createBrokerClient({ baseUrl, producerToken, workerToken }),
      interviews: new InterviewStore(doc, table),
      db: new DynamoStore(doc, table),
      service: new InterviewService(generateStructured, store),
      store,
      geminiCallsPerDay: config.geminiRequestsPerDay,
    },
    runWorker: worker.runWorker,
  };
}

let ready: ReturnType<typeof init> | undefined;

export async function handler(_event: unknown, context: { getRemainingTimeInMillis(): number }) {
  ready ??= init().catch((err) => {
    ready = undefined;
    throw err;
  });
  const { deps, runWorker } = await ready;
  const result = await runWorker(deps, () => context.getRemainingTimeInMillis());
  console.log(`[jobs] run finished: ${result.processed} processed, ${result.published} re-published`);
  return result;
}
