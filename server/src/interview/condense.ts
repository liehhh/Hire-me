// Lossless-ish shrinking of what is fed to the planning model. Only noise goes: whitespace runs, repeated lines,
// and (job descriptions only) legal/benefits boilerplate. Every responsibility, requirement and CV fact is kept.

const BOILERPLATE = [
  /equal opportunity/i,
  /\bEEO\b/,
  /all qualified applicants/i,
  /without regard to (race|gender|sex|religion|color)/i,
  /reasonable accommodation/i,
  /we (offer|provide) (a )?(competitive|generous)/i,
  /(health|dental|vision) (insurance|coverage)/i,
  /(401\(k\)|pension|paid time off|\bPTO\b|parental leave)/i,
  /privacy (policy|notice)/i,
];

export function condenseInput(text: string, opts: { dropBoilerplate?: boolean } = {}): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.replace(/[ \t\u00a0]+/g, " ").trim();
    if (!line) {
      if (out.length && out[out.length - 1] !== "") out.push("");
      continue;
    }
    if (opts.dropBoilerplate && BOILERPLATE.some((re) => re.test(line))) continue;
    const key = line.toLowerCase();
    // Repeated short lines can be meaningful (headings); only drop repeats of substantive lines.
    if (line.length > 40) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    out.push(line);
  }
  return out.join("\n").trim();
}
