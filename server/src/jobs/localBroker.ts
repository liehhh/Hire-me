import { randomUUID } from "node:crypto";
import type { BrokerClient, BrokerJob } from "./brokerClient.js";

/**
 * A single-process stand-in for the hosted broker, used by `npm run dev` when no broker is configured.
 * Same semantics the app relies on: publish, claim with a lease and receipt, acknowledge, redelivery after
 * the lease expires (so a crashed attempt is retried exactly as in production).
 */
export function createLocalBroker(leaseMs = 60_000, now: () => number = Date.now): Pick<BrokerClient, "publish" | "claim" | "ack"> {
  type Msg = { job: BrokerJob; messageId: string };
  const ready: Msg[] = [];
  const leased = new Map<string, { msg: Msg; expires: number }>();

  return {
    async publish(job) {
      ready.push({ job, messageId: randomUUID() });
    },
    async claim() {
      for (const [receipt, lease] of leased) {
        if (lease.expires <= now()) {
          leased.delete(receipt);
          ready.push(lease.msg);
        }
      }
      const msg = ready.shift();
      if (!msg) return undefined;
      const receipt = randomUUID();
      leased.set(receipt, { msg, expires: now() + leaseMs });
      return { job: { ...msg.job, messageId: msg.messageId }, redelivered: false, receipt };
    },
    async ack(receipt) {
      return leased.delete(receipt) ? "acknowledged" : "stale";
    },
  };
}
