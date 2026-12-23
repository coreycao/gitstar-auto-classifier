/**
 * Deterministic staleness signals for starred repos.
 *
 * "Dormant" is objective: recomputed for every repo on every run from
 * GitHub data (archived flag lives alongside it in the state). "Outdated"
 * (superseded / deprecated / legacy tech) is the LLM's qualitative
 * judgment, recorded once per repo at classification time — deliberately
 * kept separate, because a finished-but-stable library can be dormant
 * without being outdated, and a deprecated project can still get pushes.
 */

/** A repo with no push for this many months counts as dormant. */
const DORMANT_AFTER_MONTHS = 24;

const MONTH_MS = 30.44 * 24 * 60 * 60 * 1000;

/**
 * Evaluate whether a repo is dormant (no push for DORMANT_AFTER_MONTHS).
 * @param {{pushed_at?: string|null}} repo - repo entry with pushed_at from the GitHub API
 * @param {Date} now - injection point for tests
 * @returns {{dormant: boolean, dormant_reason: string|null}}
 */
export function evaluateDormancy(repo, now = new Date()) {
  const pushed = repo.pushed_at ? new Date(repo.pushed_at) : null;
  if (!pushed || Number.isNaN(pushed.getTime())) {
    return { dormant: false, dormant_reason: null };
  }

  const months = (now - pushed) / MONTH_MS;
  if (months < DORMANT_AFTER_MONTHS) {
    return { dormant: false, dormant_reason: null };
  }

  const years = (months / 12).toFixed(1).replace(/\.0$/, '');
  return {
    dormant: true,
    dormant_reason: `no push since ${pushed.toISOString().slice(0, 10)} (${years}y)`,
  };
}

export { DORMANT_AFTER_MONTHS };
