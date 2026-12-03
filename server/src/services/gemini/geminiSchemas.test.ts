import { describe, expect, it } from "vitest";
import { blueprintOutputSchema, candidateAnalysisOutputSchema, jobAnalysisOutputSchema, toGeminiSchema } from "./geminiSchemas.js";

// Output length drives planning latency, so the list caps must reach Gemini in the JSON schema,
// not only be applied by trimming after the model has already written everything.
describe("planning schemas bound the model's output up front", () => {
  const props = (s: Record<string, any>) => s.properties as Record<string, any>;

  it("states the caps in descriptions (never maxItems, which Gemini rejects as too complex)", () => {
    expect(JSON.stringify(toGeminiSchema(jobAnalysisOutputSchema))).not.toContain("maxItems");
    expect(JSON.stringify(toGeminiSchema(candidateAnalysisOutputSchema))).not.toContain("maxItems");
    expect(JSON.stringify(toGeminiSchema(blueprintOutputSchema))).not.toContain("maxItems");
    const job = props(toGeminiSchema(jobAnalysisOutputSchema));
    expect(job.requiredSkills.description).toContain("At most 16 items");
    expect(job.preferredSkills.description).toContain("At most 12 items");
    expect(job.coreResponsibilities.description).toContain("At most 12 items");
    expect(job.toolsAndTechnologies.description).toContain("At most 30 items");

    const cv = props(toGeminiSchema(candidateAnalysisOutputSchema));
    expect(cv.claimedSkills.description).toContain("At most 30 items");
    expect(cv.skillEvidence.description).toContain("At most 15 items");
    expect(cv.projects.description).toContain("At most 5 items");

    const bp = props(toGeminiSchema(blueprintOutputSchema));
    expect(bp.stages.description).toContain("At most 10 items");
    expect(bp.competencyWeights.description).toContain("At most 12 items");
  });

  it("still trims an over-long answer instead of rejecting it", () => {
    const parsed = candidateAnalysisOutputSchema.parse({
      claimedSkills: Array.from({ length: 80 }, (_, i) => `s${i}`),
      skillEvidence: [], claimedExperience: [], projects: [], measurableAchievements: [], industries: [],
      senioritySignals: [], unclearClaims: [], missingEvidenceForJobRequirements: [],
    });
    expect(parsed.claimedSkills).toHaveLength(30);
  });
});
