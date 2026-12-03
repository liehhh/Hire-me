import express from "express";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mountSavedInterviewApi } from "./devApi.js";
import { blueprintOutput, fakeGenerate, jobOutput } from "./interview/testFixtures.js";

// `npm run dev` mounts the Lambda handler on Express: cookies, ownership, queue-backed planning end to end.

let server: ReturnType<ReturnType<typeof express>["listen"]>;
let base = "";
const JD = "We are hiring a Junior Frontend Engineer with React and strong JavaScript skills to build UI components.";

beforeAll(async () => {
  const app = express();
  mountSavedInterviewApi(app, fakeGenerate({ job_analysis: jobOutput(), interview_blueprint: blueprintOutput() }).generate);
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => void server.close());

const api = (path: string, init: RequestInit & { cookie?: string } = {}) =>
  fetch(`${base}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init.cookie ? { cookie: init.cookie } : {}) },
  });

describe("npm run dev serves the Lambda routes", () => {
  it("saves a plan under a cookie, the in-process worker finishes it, a stranger sees nothing, the old route still works", async () => {
    const created = await api("/api/interviews", { method: "POST", body: JSON.stringify({ jobDescription: JD }) });
    expect(created.status).toBe(201);
    const setCookie = created.headers.get("set-cookie")!;
    expect(setCookie).toMatch(/^iai_anon=[A-Za-z0-9_-]{43};/);
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/SameSite=Lax/);
    expect(setCookie).not.toMatch(/Secure/); // plain http on localhost
    const cookie = setCookie.split(";")[0]!;
    const id = (await created.json()).interview.interviewId as string;

    const current = await (await api("/api/interviews/current", { cookie })).json();
    expect(current.interview.interviewId).toBe(id);
    expect((await (await api("/api/interviews/current")).json()).interview).toBeNull();
    expect((await api(`/api/interviews/${id}`)).status).toBe(404);

    let state = "pending";
    for (let i = 0; i < 40 && state === "pending"; i++) {
      await new Promise((r) => setTimeout(r, 250));
      state = (await (await api(`/api/interviews/${id}`, { cookie })).json()).interview.plan.state;
    }
    expect(state).toBe("ready");

    // Existing callers: the original synchronous route answers as before.
    const legacy = await api("/api/interview/analyze", { method: "POST", body: JSON.stringify({ jobDescription: JD }) });
    expect(legacy.status).toBe(200);
    expect((await legacy.json()).sessionId).toBeTruthy();
  }, 15_000);
});
