/**
 * THE access rule: which document teams a caller's team may see.
 * Applied inside search and section lookup, before any ranking, so restricted content
 * never reaches the reranker, the LLM or the response. Unknown teams see nothing.
 */
const TEAM_VISIBILITY = new Map<string, readonly string[]>([
  ["hr", ["hr", "all"]],
  ["finance", ["finance", "all"]],
  ["general", ["all"]],
]);

export function allowedTeams(team: string): Set<string> {
  return new Set(TEAM_VISIBILITY.get(team) ?? []);
}
