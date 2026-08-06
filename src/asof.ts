/**
 * DM_ASOF handling. The frozen date T. The proxy refuses to start without a valid
 * ISO date (YYYY-MM-DD) here. P1 validates but does not otherwise consume the value
 * beyond folding it into cache keys.
 */
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** True when `s` is a real calendar date in strict YYYY-MM-DD form. */
export function isValidIsoDate(s: string): boolean {
  if (!ISO_DATE_RE.test(s)) {
    return false;
  }
  const parts = s.split("-");
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

/**
 * Read and validate DM_ASOF from the given environment (defaults to process.env).
 * Exits the process nonzero with a one-line stderr message on any problem.
 */
export function requireAsof(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env["DM_ASOF"];
  if (raw === undefined || raw === "") {
    fail("DM_ASOF is required (expected an ISO date YYYY-MM-DD)");
  }
  // raw is guaranteed string here by the guard above, but TS needs the narrowing.
  const value = raw as string;
  if (!isValidIsoDate(value)) {
    fail(`DM_ASOF must be an ISO date YYYY-MM-DD, got: ${JSON.stringify(value)}`);
  }
  return value;
}

function fail(message: string): never {
  process.stderr.write(`dm-runtime: ${message}\n`);
  process.exit(1);
}
