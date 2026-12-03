import express from "express";
import cors from "cors";
import { config, LIMITS } from "./config.js";
import { mountSavedInterviewApi } from "./devApi.js";
import { errorHandler } from "./routes/interview.js";
import { verifyGeminiModel } from "./services/gemini/geminiClient.js";
import { ipRateLimit } from "./services/rateLimiter.js";
import { createDeepgramSynthesizer, speak } from "./services/tts/ttsService.js";
import { createDeepgramTokenIssuer, issueSttToken } from "./services/stt/sttService.js";

// React -> this server -> Gemini. The browser never sees the Gemini key or
// prompts; it only receives validated, structured results.

let modelStatus: "unchecked" | "ok" | "unavailable" = "unchecked";
let modelStatusMessage = "";

async function main() {
  if (!config.geminiApiKey) {
    console.error("\n[config] GEMINI_API_KEY is not set. Copy server/.env.example to server/.env and fill it in.\n");
    process.exit(1);
  }

  if (config.geminiStartupCheck) {
    const result = await verifyGeminiModel();
    if (result.ok) {
      modelStatus = "ok";
      console.log(`[gemini] model "${config.geminiModel}" is available.`);
    } else if (result.fatal) {
      console.error(`\n[config] ${result.message}\n`);
      process.exit(1);
    } else {
      // Rate limit or network blip: start anyway, requests will surface it.
      modelStatus = "unavailable";
      modelStatusMessage = result.message;
      console.warn(`[gemini] startup check for "${config.geminiModel}" did not succeed: ${result.message}`);
    }
  }

  const app = express();
  app.set("trust proxy", "loopback");
  // credentials: the anonymous-session cookie rides on these cross-origin calls.
  app.use(cors({ origin: config.clientOrigin, credentials: true }));

  app.get("/api/health", (_req, res) => {
    res.json({ ok: true, model: config.geminiModel, modelStatus, modelStatusMessage });
  });

  // Same handler as the Lambda: /api/interview/* (as before) and /api/interviews/* (saved interviews).
  mountSavedInterviewApi(app);
  // The remaining routes read JSON bodies.
  app.use(express.json({ limit: "512kb" }));

  // The interviewer's voice (needs DEEPGRAM_API_KEY).
  if (config.ttsEnabled && config.deepgramApiKey) {
    const synthesize = createDeepgramSynthesizer({ apiKey: config.deepgramApiKey, model: config.deepgramModel });
    app.post("/api/tts", ipRateLimit(LIMITS.httpRequestsPerMinutePerIp), (req, res, next) => {
      speak(synthesize, req.body)
        .then((body) => res.json(body))
        .catch(next);
    });
  }
  // The candidate's voice: the browser streams to Deepgram with a short-lived token from here.
  if (config.sttEnabled && config.deepgramApiKey) {
    const issue = createDeepgramTokenIssuer({ apiKey: config.deepgramApiKey });
    app.post("/api/stt/token", ipRateLimit(LIMITS.httpRequestsPerMinutePerIp), (_req, res, next) => {
      issueSttToken(issue, config.deepgramSttModel)
        .then((body) => res.json(body))
        .catch(next);
    });
  }
  app.use(errorHandler);

  app.listen(config.port, () => {
    console.log(`InterviewerAI server listening on :${config.port} (Gemini model: ${config.geminiModel})`);
  });
}

void main();
