const API_ROOT = "https://api.sleeper.app/v1";

function positiveInteger(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
}

function requiredNumber(value, label) {
  const number = Number(value);
  if (value === null || value === undefined || value === "" || !Number.isFinite(number)) {
    throw new Error(`Sleeper returned an invalid ${label}.`);
  }
  return number;
}

function points(settings, field) {
  return requiredNumber(settings[field], field) + requiredNumber(settings[`${field}_decimal`] ?? 0, `${field}_decimal`) / 100;
}

async function fetchJSON(path, fetcher) {
  const response = await fetcher(`${API_ROOT}/${path}`);
  if (!response.ok) throw new Error(`Sleeper request failed (HTTP ${response.status}).`);
  try {
    return await response.json();
  } catch {
    throw new Error("Sleeper returned an unreadable response.");
  }
}

export async function discoverCurrentLeague(crosswalk, { fetcher = fetch } = {}) {
  if (!Array.isArray(crosswalk) || !crosswalk.length) {
    throw new Error("The archived Sleeper league history is unavailable.");
  }
  const latestSeason = Math.max(...crosswalk.map((row) => Number(row.season)).filter(Number.isFinite));
  if (!Number.isInteger(latestSeason)) throw new Error("The archive has no valid Sleeper season.");
  const latestRows = crosswalk.filter((row) => Number(row.season) === latestSeason);
  const previousIds = [...new Set(latestRows.map((row) => String(row.league_id ?? "").trim()).filter(Boolean))];
  if (previousIds.length !== 1 || !/^\d+$/.test(previousIds[0] ?? "")) {
    throw new Error("The latest archived season does not identify one Sleeper league.");
  }
  const previousLeagueId = previousIds[0];
  const ownerIds = [...new Set(latestRows.map((row) => String(row.owner_id ?? "").trim())
    .filter((id) => /^\d+$/.test(id)))];
  if (!ownerIds.length) throw new Error("The latest archive has no Sleeper owner IDs to identify the league.");

  const nflState = await fetchJSON("state/nfl", fetcher);
  const currentSeason = positiveInteger(nflState?.league_season) ?? positiveInteger(nflState?.season);
  if (!currentSeason) throw new Error("Sleeper did not report a valid NFL league season.");
  if (latestSeason > currentSeason) throw new Error("The archived Sleeper data is newer than Sleeper's current NFL season.");
  if (latestSeason === currentSeason) {
    return { leagueId: previousLeagueId, season: currentSeason, archiveSeason: latestSeason, matchedOwners: ownerIds.length };
  }

  const lookups = await Promise.allSettled(ownerIds.map((ownerId) =>
    fetchJSON(`user/${encodeURIComponent(ownerId)}/leagues/nfl/${currentSeason}`, fetcher)));
  const candidates = new Map();
  let successfulLookups = 0;
  for (let index = 0; index < lookups.length; index++) {
    const lookup = lookups[index];
    if (lookup.status !== "fulfilled" || !Array.isArray(lookup.value)) continue;
    successfulLookups++;
    for (const league of lookup.value) {
      const leagueId = String(league?.league_id ?? "");
      if (!/^\d+$/.test(leagueId) || String(league.previous_league_id ?? "") !== previousLeagueId ||
          Number(league.season) !== currentSeason || league.sport !== "nfl" || league.season_type !== "regular" ||
          !["in_season", "post_season", "complete"].includes(league.status)) continue;
      if (!candidates.has(leagueId)) candidates.set(leagueId, { league, owners: new Set() });
      candidates.get(leagueId).owners.add(ownerIds[index]);
    }
  }
  if (!candidates.size) {
    if (!successfulLookups) throw new Error("Sleeper could not list leagues for the archived owners. Try refreshing in a moment.");
    throw new Error(`Could not find a ${currentSeason} Sleeper league continuing the ${latestSeason} archive.`);
  }
  const ranked = [...candidates.entries()].sort((a, b) => b[1].owners.size - a[1].owners.size);
  if (ranked.length > 1 && ranked[0][1].owners.size === ranked[1][1].owners.size) {
    throw new Error("More than one current Sleeper league continues the archive; automatic selection would be ambiguous.");
  }
  const [leagueId, match] = ranked[0];
  return { leagueId, season: currentSeason, archiveSeason: latestSeason, matchedOwners: match.owners.size };
}

function currentScoringWeek(league, nflState, season) {
  const leagueSettings = league.settings ?? {};
  const stateSeason = Number(nflState.league_season ?? nflState.season);
  const stateWeek = positiveInteger(nflState.display_week) ?? positiveInteger(nflState.week);
  const leagueWeek = positiveInteger(leagueSettings.leg) ?? positiveInteger(leagueSettings.last_scored_leg);
  return stateSeason === season ? stateWeek ?? leagueWeek ?? 1 : leagueWeek ?? stateWeek ?? 1;
}

function normalizeTeam(roster, users, leagueId, season) {
  const rosterId = positiveInteger(roster.roster_id);
  if (!rosterId) throw new Error("Sleeper returned a roster without a valid ID.");
  const ownerId = roster.owner_id === null || roster.owner_id === undefined || String(roster.owner_id).trim() === "" ?
    null : String(roster.owner_id);
  const user = ownerId ? users.get(ownerId) : null;
  const managerName = user?.display_name || user?.username || `Roster ${rosterId}`;
  const teamName = user?.metadata?.team_name || managerName;
  const settings = roster.settings;
  if (!settings || typeof settings !== "object") throw new Error(`Sleeper roster ${rosterId} has no season totals.`);
  return {
    season, leagueId, rosterId, ownerId, managerName, name: teamName,
    wins: requiredNumber(settings.wins, `roster ${rosterId} wins`),
    losses: requiredNumber(settings.losses, `roster ${rosterId} losses`),
    ties: requiredNumber(settings.ties, `roster ${rosterId} ties`),
    pointsFor: points(settings, "fpts"),
    pointsAgainst: points(settings, "fpts_against"),
  };
}

function normalizeMatchups(entries, teams, week) {
  if (!Array.isArray(entries)) throw new Error(`Sleeper returned invalid matchups for week ${week}.`);
  const seenRosters = new Set();
  const paired = new Map();
  const byes = [];
  for (const entry of entries) {
    const rosterId = positiveInteger(entry.roster_id);
    if (!rosterId || !teams.has(rosterId)) throw new Error(`Sleeper returned an unknown roster in week ${week}.`);
    if (seenRosters.has(rosterId)) throw new Error(`Sleeper returned duplicate roster ${rosterId} in week ${week}.`);
    seenRosters.add(rosterId);
    const team = teams.get(rosterId);
    const rawScore = entry.custom_points ?? entry.points;
    const score = rawScore === null || rawScore === undefined || rawScore === "" ? null : Number(rawScore);
    if (score !== null && !Number.isFinite(score)) throw new Error(`Sleeper returned an invalid score in week ${week}.`);
    const matchup = { ...team, score };
    if (entry.matchup_id === null || entry.matchup_id === undefined) {
      byes.push({ id: `bye:${rosterId}`, week, teams: [matchup], bye: true, leader: null });
      continue;
    }
    const id = String(entry.matchup_id);
    if (!paired.has(id)) paired.set(id, []);
    paired.get(id).push(matchup);
  }

  const matchups = [...paired.entries()].map(([id, matchupTeams]) => {
    if (matchupTeams.length > 2) throw new Error(`Sleeper returned more than two teams in matchup ${id}.`);
    if (matchupTeams.length === 1) {
      return { id: `bye:${id}`, week, teams: matchupTeams, bye: true, leader: null };
    }
    const [home, away] = [...matchupTeams].sort((a, b) => a.rosterId - b.rosterId);
    const leader = home.score === null || away.score === null || home.score === away.score ? null :
      home.score > away.score ? home.rosterId : away.rosterId;
    return { id: `matchup:${id}`, week, teams: [home, away], bye: false, leader };
  });
  return [...matchups, ...byes].sort((a, b) => a.teams[0].rosterId - b.teams[0].rosterId);
}

export async function fetchCurrentSeason(leagueId, { week, fetcher = fetch } = {}) {
  const id = String(leagueId ?? "").trim();
  if (!/^\d+$/.test(id)) throw new Error("Enter a numeric Sleeper league ID.");
  const [league, rosterData, userData, nflState] = await Promise.all([
    fetchJSON(`league/${encodeURIComponent(id)}`, fetcher),
    fetchJSON(`league/${encodeURIComponent(id)}/rosters`, fetcher),
    fetchJSON(`league/${encodeURIComponent(id)}/users`, fetcher),
    fetchJSON("state/nfl", fetcher),
  ]);
  if (!league || String(league.league_id) !== id) throw new Error("Sleeper could not find that league ID.");
  if (league.sport !== "nfl" || league.season_type !== "regular") {
    throw new Error("This view supports regular NFL fantasy leagues only.");
  }
  if (!["in_season", "post_season", "complete"].includes(league.status)) {
    throw new Error(`This league is not in an active or completed season (status: ${league.status || "unknown"}).`);
  }
  const season = positiveInteger(league.season);
  if (!season) throw new Error("Sleeper returned an invalid league season.");
  if (!Array.isArray(rosterData) || !Array.isArray(userData)) throw new Error("Sleeper returned invalid league rosters or users.");
  const currentWeek = currentScoringWeek(league, nflState ?? {}, season);
  const selectedWeek = week === undefined || week === null || week === "" ? currentWeek : positiveInteger(week);
  if (!selectedWeek || selectedWeek > currentWeek) throw new Error(`Choose a week from 1 to ${currentWeek}.`);
  const users = new Map(userData.filter((user) => user?.user_id !== undefined).map((user) => [String(user.user_id), user]));
  const teams = new Map();
  for (const roster of rosterData) {
    const team = normalizeTeam(roster, users, id, season);
    if (teams.has(team.rosterId)) throw new Error(`Sleeper returned duplicate roster ${team.rosterId}.`);
    teams.set(team.rosterId, team);
  }
  if (!teams.size) throw new Error("Sleeper returned no league rosters.");
  const entries = await fetchJSON(`league/${encodeURIComponent(id)}/matchups/${selectedWeek}`, fetcher);
  const matchups = normalizeMatchups(entries, teams, selectedWeek);
  return {
    leagueId: id,
    leagueName: league.name || "Sleeper league",
    leagueStatus: league.status,
    season,
    currentWeek,
    week: selectedWeek,
    teams: [...teams.values()].sort((a, b) => a.rosterId - b.rosterId),
    matchups,
  };
}

export function provisionalHistoryRows(current, historicalRows) {
  return current.teams.filter((team) => team.ownerId).map((team) => {
    const owner = { id: `sleeper:${team.ownerId}`, name: team.managerName };
    const latest = historicalRows.filter((row) => row.owner.id === owner.id)
      .sort((a, b) => b.season - a.season)[0];
    return {
      season: current.season,
      team: team.name,
      platform: "sleeper",
      owner,
      franchise: latest?.franchise ?? owner,
      wins: team.wins,
      losses: team.losses,
      ties: team.ties,
      pointsFor: team.pointsFor,
      pointsAgainst: team.pointsAgainst,
      regularRank: null,
      finalRank: null,
      provisional: true,
    };
  });
}
