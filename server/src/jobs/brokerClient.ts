/** The three calls of the broker's HTTPS API (see interviewer-api.md). Only identifiers ever go through it. */

export type JobType = "interview.plan" | "interview.evaluate";

export interface BrokerJob {
  type: JobType;
  interviewId: string;
  jobId: string;
}

export interface Claimed {
  job: BrokerJob & { messageId: string };
  redelivered: boolean;
  /** Opaque; valid for exactly this attempt. Never logged. */
  receipt: string;
}

/** A broker failure; `status` is the HTTP status (0 = no response, so the outcome is unknown). */
export class BrokerError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "BrokerError";
  }
}

export interface BrokerClient {
  /** Resolves only on 201 (durably queued). Throws BrokerError otherwise, including when the outcome is unknown. */
  publish(job: BrokerJob): Promise<void>;
  /** The next job, or undefined when the queue is empty. */
  claim(): Promise<Claimed | undefined>;
  /** Acknowledges; a stale receipt is not an error (the job will be redelivered and deduplicated). */
  ack(receipt: string): Promise<"acknowledged" | "stale">;
}

export interface BrokerOptions {
  baseUrl: string;
  producerToken?: string;
  workerToken?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export function createBrokerClient(opts: BrokerOptions): BrokerClient {
  const base = opts.baseUrl.replace(/\/+$/, "");
  const doFetch = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 10_000;

  async function call(path: string, token: string | undefined, body?: unknown): Promise<Response> {
    if (!token) throw new BrokerError(0, "not_configured", "The broker token for this call is not configured.");
    try {
      return await doFetch(`${base}${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      // Dropped connection or timeout: the request may or may not have been processed.
      throw new BrokerError(0, "outcome_unknown", "No answer from the broker.");
    }
  }

  async function fail(res: Response): Promise<never> {
    const data = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
    throw new BrokerError(res.status, data?.error?.code ?? "unknown", data?.error?.message ?? `Broker answered ${res.status}.`);
  }

  return {
    async publish(job) {
      const res = await call("/api/v1/jobs", opts.producerToken, job);
      if (res.status !== 201) await fail(res);
    },
    async claim() {
      const res = await call("/api/v1/jobs/claim", opts.workerToken);
      if (res.status === 204) return undefined;
      if (res.status !== 200) await fail(res);
      const data = (await res.json()) as Claimed;
      return { job: data.job, redelivered: data.redelivered, receipt: data.receipt };
    },
    async ack(receipt) {
      const res = await call("/api/v1/jobs/ack", opts.workerToken, { receipt });
      if (res.status === 200) return "acknowledged";
      if (res.status === 409) {
        const data = (await res.json().catch(() => null)) as { error?: { code?: string } } | null;
        if (data?.error?.code === "stale_receipt") return "stale";
      }
      return fail(res);
    },
  };
}
