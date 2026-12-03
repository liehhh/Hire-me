import { describe, expect, it } from "vitest";
import { condenseInput } from "./condense.js";

describe("condenseInput", () => {
  it("collapses whitespace and repeated substantive lines but keeps every distinct fact", () => {
    const out = condenseInput("Build  React   apps\n\n\n\nBuild  React apps with TypeScript for payments teams\nBuild React apps with TypeScript for payments teams\nSkills\nSkills\n");
    expect(out).toBe("Build React apps\n\nBuild React apps with TypeScript for payments teams\nSkills\nSkills");
  });

  it("drops legal and benefits boilerplate only when asked (job descriptions), never from a CV by default", () => {
    const text = "5+ years of Go\nGlobex is an equal opportunity employer.\nWe offer a competitive salary and private health insurance.\nOwn the billing service";
    expect(condenseInput(text, { dropBoilerplate: true })).toBe("5+ years of Go\nOwn the billing service");
    expect(condenseInput(text)).toContain("equal opportunity");
  });
});
