from __future__ import annotations

TEAM_VISIBILITY: dict[str, set[str]] = {
    "hr": {"hr", "all"},
    "finance": {"finance", "all"},
    "general": {"all"},
}


def allowed_teams(team: str) -> set[str]:
    """Return document teams visible to the caller's team."""
    if team not in TEAM_VISIBILITY:
        return set()
    return set(TEAM_VISIBILITY[team])


def team_filter_list(team: str) -> list[str]:
    return sorted(allowed_teams(team))