import type { BrokerClient, BrokerJob } from "./brokerClient.js";
import { BrokerError } from "./brokerClient.js";
import { parseEntry, UNIT_OF, type InterviewStore } from "./interviewStore.js";

type Producer = Pick<BrokerClient, "publish">;

/**
 * Publishes one job and records the confirmation. Never throws: whatever goes wrong (broker down, unknown
 * outcome, a failed bookkeeping write) the job stays in the outbox and the sweeper publishes it again with
 * the same jobId, which the worker deduplicates.
 */
export async function publishJob(broker: Producer, interviews: InterviewStore, job: BrokerJob): Promise<boolean> {
  try {
    await broker.publish(job);
  } catch (err) {
    const status = err instanceof BrokerError ? `${err.status} ${err.code}` : "error";
    console.warn(`[jobs] publish of ${job.jobId} not confirmed (${status}); it stays queued for retry`);
    return false;
  }
  try {
    await interviews.markPublished(job);
  } catch (err) {
    console.warn(`[jobs] ${job.jobId} was published but could not be marked; it may be published once more`, err);
  }
  return true;
}

/** Re-publishes every job in the outbox that is due. Entries that no longer matter are dropped. Returns how many were published. */
export async function flushOutbox(broker: Producer, interviews: InterviewStore, now = Date.now()): Promise<number> {
  let published = 0;
  for (const entry of await interviews.outboxEntries()) {
    const job = parseEntry(entry);
    const item = job && (await interviews.getAny(job.interviewId));
    const rec = job && item?.[UNIT_OF[job.type]];
    if (!job || !rec || rec.jobId !== job.jobId || rec.state !== "pending" || !rec.needsPublish) {
      await interviews.outboxRemove(entry); // superseded, finished or malformed
      continue;
    }
    if (rec.notBefore && rec.notBefore > now) continue;
    if (await publishJob(broker, interviews, job)) published++;
  }
  return published;
}
