import type {
  AnswerCritique,
  AnswerEvaluation,
  CompetencyScore,
  EvidenceBasedFinding,
  ImprovedAnswer,
  InterviewReport,
  Recommendation,
} from "../../../shared/interviewTypes.js";
import type { ReportOutput } from "../services/gemini/geminiSchemas.js";
import { matchCompetency } from "./blueprint.js";
import { criticalCompetencies, elapsedMinutes } from "./flow.js";
import type { InterviewSession } from "./session.js";
import { isFaithfulQuote, mentionsTerm, supportRatio, words } from "./text.js";

// Validation pass run on every model-written report before it reaches the
// browser. Anything that can't be traced to the transcript is removed or
// downgraded, and the numbers are recomputed here rather than trusted.

export interface AnsweredQuestion {
  questionId: string;
  question: string;
  competency: string;
  difficulty: number;
  answer: string;
}

const RECOMMENDATION_BANDS: [number, Recommendation][] = [
  [80, "strong_yes"],
  [65, "yes"],
  [50, "mixed"],
  [0, "no"],
];
const BAND_ORDER: Recommendation[] = ["no", "mixed", "yes", "strong_yes"];

export function recommendationForScore(score: number): Recommendation {
  return RECOMMENDATION_BANDS.find(([min]) => score >= min)![1];
}

/**
 * Weighted score out of 100 across ALL competencies. A competency with no
 * evidence contributes 0: an interview that only tested 2 of 6 topics cannot
 * score like one that tested all of them. (Those competencies are still shown
 * as "insufficient evidence", not as failures, and a no-evidence interview
 * returns null.)
 */
export function weightedOverallScore(scores: Pick<CompetencyScore, "score" | "weight">[]): number | null {
  const weighted = scores.filter((s) => s.weight > 0);
  if (!weighted.some((s) => s.score !== null)) return null;
  const denom = weighted.reduce((sum, s) => sum + s.weight, 0);
  if (denom === 0) return null;
  const num = weighted.reduce((sum, s) => sum + (s.score ?? 0) * s.weight, 0);
  return Math.round((num / denom) * 10);
}

/** Technology-ish terms known for this interview, used to detect invented ones. */
function knownTerms(session: InterviewSession): string[] {
  const { jobProfile: job, candidateProfile: cv } = session;
  const terms = new Set<string>();
  for (const t of [
    ...job.toolsAndTechnologies,
    ...job.requiredSkills.map((s) => s.name),
    ...job.preferredSkills.map((s) => s.name),
    ...cv.claimedSkills,
  ]) {
    // Only short, specific names — "Communication skills" isn't a technology.
    if (t && t.split(/\s+/).length <= 3) terms.add(t);
  }
  return [...terms];
}

/** Terms mentioned in `text` that the candidate never said and the CV never states. */
function inventedTerms(text: string, terms: string[], evidenceCorpus: string): string[] {
  return terms.filter((t) => mentionsTerm(text, t) && !mentionsTerm(evidenceCorpus, t));
}

const PLACEHOLDER = /\[[^\]]*\]/g;

/** Replaces numbers/metrics in a model answer that the candidate never stated. */
function scrubInventedNumbers(text: string, evidenceCorpus: string): { text: string; count: number } {
  let count = 0;
  const placeholders: string[] = [];
  const masked = text.replace(PLACEHOLDER, (m) => {
    placeholders.push(m);
    return `\u0000${placeholders.length - 1}\u0000`;
  });
  // Standalone numbers only — "S3", "EC2" or "OAuth2" are names, not metrics.
  const NUMBER = /(?<![\p{L}\p{N}.])\d[\d,.]*(?:\s*(?:%|(?:percent|x|k|ms|seconds|minutes|hours|days|users|requests)\b))?(?![\p{L}\p{N}])/giu;
  const scrubbed = masked.replace(NUMBER, (m) => {
    const digits = m.match(/\d[\d,.]*/)![0].replace(/[.,]+$/, "");
    if (evidenceCorpus.includes(digits)) return m;
    count++;
    return `[insert the real metric]${m.match(/[.,]+$/)?.[0] ?? ""}`;
  });
  // eslint-disable-next-line no-control-regex -- NUL is the placeholder delimiter
  const restored = scrubbed.replace(/\u0000(\d+)\u0000/g, (_m, i) => placeholders[Number(i)]);
  return { text: restored.replace(/\s+/g, " ").trim(), count };
}

/**
 * Most a competency can score given how much the candidate actually said in
 * its best answer. A one-line reply can't demonstrate more than "some signal",
 * whatever the model thought of its wording.
 */
const SUBSTANCE_CAPS: [number, number][] = [
  [8, 2],
  [20, 4],
  [40, 6],
  [80, 8],
];
export function substanceCap(answerWords: number): number {
  return SUBSTANCE_CAPS.find(([below]) => answerWords < below)?.[1] ?? 10;
}

/** 0..10 quality of one answer from the per-answer evaluation dimensions (each 0..5). */
export function evaluationScore(e: AnswerEvaluation): number {
  const dims: [number | null, number][] = [
    [e.technicalAccuracy, 2],
    [e.depth, 2],
    [e.specificity, 2],
    [e.relevance, 2],
    [e.ownership, 1],
    [e.outcomeEvidence, 1],
    [e.structure, 1],
  ];
  const used = dims.filter(([v]) => v !== null) as [number, number][];
  const total = used.reduce((s, [, w]) => s + w, 0);
  return (used.reduce((s, [v, w]) => s + v * w, 0) / total) * 2;
}

export function buildValidatedReport(
  raw: ReportOutput,
  session: InterviewSession,
  answered: AnsweredQuestion[],
  now: number
): InterviewReport {
  const notes: string[] = [];
  const transcriptCorpus = answered.map((a) => a.answer).join("\n");
  const evidenceCorpus = `${transcriptCorpus}\n${session.resumeText}`;
  const terms = knownTerms(session);
  const weights = session.blueprint.competencyWeights;

  // 1-2. Competency scores: canonical list from the blueprint, quotes must
  // exist in the transcript, no evidence => null.
  let droppedQuotes = 0;
  const competencyScores: CompetencyScore[] = weights.map((w) => {
    const modelEntry = raw.competencyScores.find((c) => matchCompetency(c.competency, [w]) !== undefined);
    const quotes = (modelEntry?.supportingQuotes ?? []).filter((q) => {
      const ok = isFaithfulQuote(q, transcriptCorpus);
      if (!ok) droppedQuotes++;
      return ok;
    });
    const interviewEvidence = session.evaluations.filter(
      (e) => e.competency === w.competency && e.evaluation.relevance >= 2
    ).length;
    const hasEvidence = interviewEvidence > 0 || quotes.length > 0;
    let score = modelEntry?.score ?? null;
    let evidenceStatus = modelEntry?.evidenceStatus ?? "insufficient_evidence";
    if (!hasEvidence || score === null || evidenceStatus === "insufficient_evidence") {
      if (score !== null && !hasEvidence) {
        notes.push(`"${w.competency}" had no interview evidence, so its score was removed.`);
      }
      score = null;
      evidenceStatus = "insufficient_evidence";
    }
    // Calibration: the model's number is one opinion. Anchor it to the
    // per-answer evaluations (so the same answers give the same score run to
    // run, and a harsh outlier is pulled up) and cap it by how much was said.
    if (score !== null) {
      const evals = session.evaluations.filter((e) => e.competency === w.competency && e.evaluation.relevance >= 1);
      const before = score;
      if (evals.length > 0) {
        const anchor = evals.reduce((sum, e) => sum + evaluationScore(e.evaluation), 0) / evals.length;
        score = 0.5 * score + 0.5 * anchor;
      }
      const wordCounts = answered.filter((a) => matchCompetency(a.competency, [w]) !== undefined).map((a) => words(a.answer).length);
      if (wordCounts.length > 0) score = Math.min(score, substanceCap(Math.max(...wordCounts)));
      if (Math.abs(score - before) >= 1) {
        notes.push(`"${w.competency}" score calibrated from ${Math.round(before * 10) / 10} to ${Math.round(score * 10) / 10} using per-answer evaluations and answer length.`);
      }
    }
    return {
      competency: w.competency,
      score: score === null ? null : Math.round(score * 10) / 10,
      weight: w.weight,
      evidenceStatus,
      supportingQuotes: quotes,
      concerns: modelEntry?.concerns ?? [],
    };
  });
  if (droppedQuotes > 0) {
    notes.push(`${droppedQuotes} quote(s) were removed because they could not be found in the transcript.`);
  }

  // 11. Overall score is computed, never taken from the model.
  const overallScore = weightedOverallScore(competencyScores);
  const unassessed = competencyScores.filter((c) => c.score === null && c.weight > 0);
  if (overallScore !== null && unassessed.length > 0) {
    const share = Math.round((unassessed.reduce((n, c) => n + c.weight, 0) / (weights.reduce((n, w) => n + w.weight, 0) || 1)) * 100);
    notes.push(`The overall score counts the ${unassessed.length} competencies with no evidence (${share}% of the weight) as 0, so it reflects how much of the role was actually demonstrated.`);
  }

  const totalWeight = weights.reduce((s, w) => s + w.weight, 0) || 1;
  const coveredWeight = competencyScores.filter((c) => c.score !== null).reduce((s, c) => s + c.weight, 0);
  const coverage = coveredWeight / totalWeight;
  const critical = criticalCompetencies(session).map((c) => c.competency);
  const criticalCovered = critical.filter((c) => competencyScores.find((s) => s.competency === c)?.score !== null);
  const criticalMissed = critical.filter((c) => !criticalCovered.includes(c));
  const criticalCoverage = critical.length ? criticalCovered.length / critical.length : 1;

  // A handful of words in total is not enough to recommend anyone.
  const totalWords = answered.reduce((n, a) => n + words(a.answer).length, 0);
  const tooLittleSaid = totalWords < 60;

  // Recommendation must agree with the computed score (± one band).
  let recommendation: Recommendation = raw.recommendation;
  if (overallScore === null || coverage < 0.5 || criticalCoverage < 0.5 || tooLittleSaid) {
    if (recommendation !== "insufficient_evidence") {
      notes.push(
        tooLittleSaid
          ? "Recommendation set to insufficient evidence: the answers were too short to judge."
          : "Recommendation set to insufficient evidence: too few competencies were assessed."
      );
    }
    recommendation = "insufficient_evidence";
  } else if (recommendation !== "insufficient_evidence") {
    const computed = recommendationForScore(overallScore);
    if (Math.abs(BAND_ORDER.indexOf(computed) - BAND_ORDER.indexOf(recommendation)) > 1) {
      notes.push(`Recommendation adjusted to match the weighted score of ${overallScore}.`);
      recommendation = computed;
    }
  }

  // 12. Confidence drops with incomplete evidence or a short interview.
  const durationMinutes = Math.round(elapsedMinutes(session, now));
  const planned = session.blueprint.estimatedDurationMinutes;
  let confidence = Math.min(raw.confidence, 0.3 + 0.65 * coverage);
  if (answered.length < 4) confidence *= 0.7;
  if (tooLittleSaid) confidence *= 0.5;
  if (durationMinutes < planned * 0.5) {
    confidence *= 0.8;
    notes.push(`The interview ran ${durationMinutes} of ~${planned} planned minutes, so confidence is reduced.`);
  }
  confidence = Math.round(confidence * 100) / 100;

  // 2-3, 9. Findings need specific, transcript-backed evidence; strengths may
  // not mention technologies the candidate never brought up.
  const checkFinding = (f: EvidenceBasedFinding, kind: "strength" | "weakness") => {
    if (f.statement.length < 12 || f.evidence.length < 8) return false;
    if (kind === "strength") {
      const backed = isFaithfulQuote(f.evidence, transcriptCorpus) || supportRatio(f.evidence, transcriptCorpus) >= 0.6;
      if (!backed) return false;
      if (inventedTerms(`${f.statement} ${f.evidence}`, terms, evidenceCorpus).length > 0) return false;
    }
    return true;
  };
  const strengths = raw.strengths.filter((f) => checkFinding(f, "strength"));
  const weaknesses = raw.weaknesses.filter((f) => checkFinding(f, "weakness"));
  const droppedFindings = raw.strengths.length - strengths.length + (raw.weaknesses.length - weaknesses.length);
  if (droppedFindings > 0) {
    notes.push(`${droppedFindings} finding(s) were removed because they were not supported by the transcript.`);
  }

  // 4. Improved answers: only candidate-stated facts; invented numbers and
  // technologies become placeholders.
  let scrubbed = 0;
  const improvedAnswers: ImprovedAnswer[] = [];
  for (const ia of raw.improvedAnswers) {
    const qa = answered.find((a) => a.questionId === ia.questionId);
    if (!qa) continue;
    const corpus = `${qa.answer}\n${session.resumeText}`;
    const facts = ia.factsStatedByCandidate.filter((f) => supportRatio(f, corpus) >= 0.6);
    scrubbed += ia.factsStatedByCandidate.length - facts.length;
    const scrubResult = scrubInventedNumbers(ia.exampleAnswer, corpus);
    let text = scrubResult.text;
    const count = scrubResult.count;
    scrubbed += count;
    // Technologies named in the question itself are fair to reference.
    for (const term of inventedTerms(text, terms, `${corpus}\n${qa.question}`)) {
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      text = text.replace(new RegExp(escaped, "gi"), "[insert the real technology]");
      scrubbed++;
    }
    improvedAnswers.push({
      questionId: qa.questionId,
      question: qa.question,
      factsStatedByCandidate: facts,
      suggestedStructure: ia.suggestedStructure,
      missingDetails: ia.missingDetails,
      exampleAnswer: text,
    });
  }
  if (scrubbed > 0) {
    notes.push(`${scrubbed} unsupported detail(s) in suggested answers were replaced with placeholders.`);
  }

  // Critiques: question/answer text always comes from the real transcript.
  const answerCritiques: AnswerCritique[] = answered.map((qa) => {
    const c = raw.answerCritiques.find((x) => x.questionId === qa.questionId);
    return {
      questionId: qa.questionId,
      question: qa.question,
      answer: qa.answer,
      score: c?.score ?? null,
      whatWorked: c?.whatWorked ?? [],
      whatWasMissing: c?.whatWasMissing ?? (c ? [] : ["This answer was not reviewed in detail."]),
      factualOrTechnicalConcerns: c?.factualOrTechnicalConcerns ?? [],
      betterStructure: c?.betterStructure ?? [],
      improvedAnswer: improvedAnswers.find((ia) => ia.questionId === qa.questionId)?.exampleAnswer,
    };
  });

  // 5, 7. Untested competencies are listed as missing evidence, not failures.
  const missingEvidence = [...raw.missingEvidence];
  for (const c of competencyScores.filter((s) => s.score === null)) {
    if (!missingEvidence.some((m) => m.toLowerCase().includes(c.competency.toLowerCase()))) {
      missingEvidence.push(`There was insufficient interview evidence to assess ${c.competency}.`);
    }
  }

  // 6. Difficulty sanity check against the job's seniority.
  if (answered.length > 0) {
    const avg = answered.reduce((s, a) => s + a.difficulty, 0) / answered.length;
    const { baseline, maximum } = session.blueprint.difficultyProfile;
    if (avg > maximum + 0.5 || avg < baseline - 1) {
      notes.push(
        `Average question difficulty (${avg.toFixed(1)}) was outside the planned ${baseline}-${maximum} range for this seniority.`
      );
    }
  }
  if (criticalMissed.length > 0) {
    notes.push(`Critical competencies not assessed: ${criticalMissed.join(", ")}.`);
  }

  return {
    overallScore,
    recommendation,
    confidence,
    summary: raw.summary,
    competencyScores,
    strengths,
    weaknesses,
    answerCritiques,
    missingEvidence,
    cvVerificationNotes: session.candidateProfile.hasResume ? raw.cvVerificationNotes : [],
    recommendedPractice: raw.recommendedPractice,
    improvedAnswers,
    validationNotes: notes,
    interviewStats: {
      questionsAsked: session.questionCount,
      durationMinutes,
      plannedMinutes: planned,
      criticalCompetenciesCovered: criticalCovered,
      criticalCompetenciesMissed: criticalMissed,
    },
  };
}

/** Report for an interview with no answers — no Gemini call needed. */
export function emptyReport(session: InterviewSession, now: number): InterviewReport {
  const raw: ReportOutput = {
    summary: "The interview ended before any answers were given, so there is no evidence to assess.",
    recommendation: "insufficient_evidence",
    confidence: 0,
    competencyScores: [],
    strengths: [],
    weaknesses: [],
    answerCritiques: [],
    missingEvidence: [],
    cvVerificationNotes: [],
    recommendedPractice: [],
    improvedAnswers: [],
  };
  const report = buildValidatedReport(raw, session, [], now);
  report.validationNotes = ["No answers were recorded; no AI report was generated."];
  return report;
}
