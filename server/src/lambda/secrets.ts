import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";

// Secrets live in SSM Parameter Store, never in function environment variables or the repository.
// Each is read once per cold start. `config` must be imported only afterwards (it reads process.env at import time).

/** Copies an SSM SecureString into `process.env[target]`; a value already in the environment (local runs, tests) wins. */
export async function loadSsmIntoEnv(target: string, parameterEnv: string, required: boolean): Promise<void> {
  if (process.env[target]) return;
  const name = process.env[parameterEnv];
  if (!name) {
    if (required) throw new Error(`Set ${parameterEnv} (SSM parameter name) or ${target}.`);
    return;
  }
  const out = await new SSMClient({}).send(new GetParameterCommand({ Name: name, WithDecryption: true }));
  const value = out.Parameter?.Value;
  if (!value) throw new Error(`SSM parameter ${name} is empty.`);
  process.env[target] = value;
}

export const loadGeminiKey = () => loadSsmIntoEnv("GEMINI_API_KEY", "GEMINI_API_KEY_PARAMETER", true);

/** Broker tokens are optional for the API (the saved-interview endpoints stay off without them); the worker requires them. */
export async function loadBrokerTokens(roles: { producer: boolean; worker: boolean }): Promise<void> {
  await Promise.all([
    roles.producer ? loadSsmIntoEnv("INTERVIEWER_PRODUCER_TOKEN", "INTERVIEWER_PRODUCER_TOKEN_PARAMETER", false) : undefined,
    roles.worker ? loadSsmIntoEnv("INTERVIEWER_WORKER_TOKEN", "INTERVIEWER_WORKER_TOKEN_PARAMETER", false) : undefined,
  ]);
}
