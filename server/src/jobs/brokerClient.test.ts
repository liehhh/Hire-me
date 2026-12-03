import { describe, expect, it } from "vitest";
import { BrokerError, createBrokerClient } from "./brokerClient.js";

const job = { type: "interview.plan", interviewId: "iv-1", jobId: "plan-iv-1-1" } as const;

function client(respond: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const seen: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return respond(url, init);
  }) as unknown as typeof fetch;
  return { seen, broker: createBrokerClient({ baseUrl: "https://broker.example/", producerToken: "P", workerToken: "W", fetchImpl }) };
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("broker HTTPS client", () => {
  it("publishes only the three identifiers, with the producer token and the receipt-free body", async () => {
    const { seen, broker } = client(() => json(201, { status: "queued" }));
    await broker.publish(job);
    expect(seen[0]!.url).toBe("https://broker.example/api/v1/jobs");
    expect((seen[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer P");
    expect(JSON.parse(seen[0]!.init.body as string)).toEqual(job);
  });

  it("maps publish failures to errors that say whether the outcome is known", async () => {
    const full = client(() => json(429, { error: { code: "queue_full", message: "full" } }));
    await expect(full.broker.publish(job)).rejects.toMatchObject({ status: 429, code: "queue_full" });
    const dropped = client(() => Promise.reject(new TypeError("fetch failed")));
    await expect(dropped.broker.publish(job)).rejects.toMatchObject({ status: 0, code: "outcome_unknown" });
    await expect(dropped.broker.publish(job)).rejects.toBeInstanceOf(BrokerError);
  });

  it("claims with the worker token, treats 204 as empty, and sends the receipt in the body (never the URL) to ack", async () => {
    const claimed = { job: { ...job, messageId: "m1" }, redelivered: true, receipt: "R", leaseExpiresAt: "x", leaseSeconds: 5 };
    const { seen, broker } = client((url) => (url.endsWith("/claim") ? json(200, claimed) : json(200, { status: "acknowledged" })));
    expect(await broker.claim()).toEqual({ job: claimed.job, redelivered: true, receipt: "R" });
    expect(await broker.ack("R")).toBe("acknowledged");
    expect((seen[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer W");
    expect(seen[1]!.url).not.toContain("R");
    expect(JSON.parse(seen[1]!.init.body as string)).toEqual({ receipt: "R" });

    expect(await client(() => new Response(null, { status: 204 })).broker.claim()).toBeUndefined();
  });

  it("a stale receipt is not an error; other ack failures are", async () => {
    expect(await client(() => json(409, { error: { code: "stale_receipt", message: "" } })).broker.ack("R")).toBe("stale");
    await expect(client(() => json(502, { error: { code: "ack_outcome_unknown", message: "" } })).broker.ack("R")).rejects.toMatchObject({ status: 502 });
  });
});
