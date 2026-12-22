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

function rosterPair(first, second) {
  return [first, second].sort((a, b) => a - b).join(":");
}

function bracketMetadata(league, winners, losers) {
  const playoffStart = positiveInteger(league.settings?.playoff_week_start);
  const start = playoffStart ?? Number.MAX_SAFE_INTEGER;
  const games = new Map();
  const playoffRosters = new Set();
  for (const [entries, stage] of [[winners, "playoff"], [losers, "placement"]]) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      const first = positiveInteger(entry.t1);
      const second = positiveInteger(entry.t2);
      if (!first || !second) continue;
      playoffRosters.add(first);
      playoffRosters.add(second);
      const week = start + Number(entry.r || 1) - 1;
      const key = `${week}:${rosterPair(first, second)}`;
      games.set(key, { stage, winner: positiveInteger(entry.w) });
    }
  }
  return { playoffStart: start, games, playoffRosters };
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

function normalizeMatchups(entries, teams, week, { currentWeek, leagueStatus, regularWeeks, brackets } = {}) {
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
    const bracket = brackets?.games.get(`${week}:${rosterPair(home.rosterId, away.rosterId)}`);
    const stage = week < (brackets?.playoffStart ?? Infinity) ? "regular" : bracket?.stage ?? "placement";
    const scoreComplete = leagueStatus === "complete" || week < currentWeek || Boolean(bracket?.winner);
    const complete = scoreComplete && (stage !== "playoff" || Boolean(bracket?.winner));
    const winner = bracket?.winner ?? (complete && stage !== "playoff" && leader !== null ? leader : null);
    return { id: `matchup:${id}`, week, teams: [home, away], bye: false, leader, stage, complete, winner,
      regularWeeks, bracketKnown: Boolean(bracket) };
  });
  return [...matchups, ...byes].sort((a, b) => a.teams[0].rosterId - b.teams[0].rosterId);
}

function starterRows(entries, playerIndex, week, leagueStatus, currentWeek, brackets) {
  const starters = [];
  let scorePairs = 0;
  let missingScores = 0;
  if (!Array.isArray(entries)) return { starters, scorePairs, missingScores, available: false };
  for (const entry of entries) {
    const players = entry.starters;
    const scores = entry.starters_points;
    if (!Array.isArray(players) || !Array.isArray(scores) || players.length !== scores.length) {
      missingScores++;
      continue;
    }
    for (let index = 0; index < players.length; index++) {
      const player = String(players[index] ?? "");
      if (!player || player === "0") continue;
      const value = scores[index] === null || scores[index] === undefined || scores[index] === "" ? null : Number(scores[index]);
      if (value === null || !Number.isFinite(value)) {
        missingScores++;
        continue;
      }
      scorePairs++;
      const metadata = playerIndex?.[player] ?? {};
      const stage = week < (brackets?.playoffStart ?? Infinity) ? "regular" :
        brackets?.playoffRosters.has(Number(entry.roster_id)) ? "playoff" : "placement";
      starters.push({
        week,
        rosterId: Number(entry.roster_id),
        player,
        name: metadata.full_name || [metadata.first_name, metadata.last_name].filter(Boolean).join(" ") || `Player ${player}`,
        position: metadata.position || "Unknown",
        points: Math.round(value * 100),
        stage,
        complete: leagueStatus === "complete" || week < currentWeek,
        provisional: leagueStatus !== "complete" || week === currentWeek,
      });
    }
  }
  return { starters, scorePairs, missingScores, available: entries.some((entry) => Array.isArray(entry.starters_points)) };
}

function normalizeDrafts(drafts, picksByDraft, teams) {
  if (!Array.isArray(drafts)) return [];
  return drafts.map((draft, index) => {
    const picks = picksByDraft[index];
    const normalizedPicks = (Array.isArray(picks) ? picks : []).flatMap((pick) => {
      const rosterId = positiveInteger(pick.roster_id);
      const team = teams.get(rosterId);
      const metadata = pick.metadata ?? {};
      const name = [metadata.first_name, metadata.last_name].filter(Boolean).join(" ") ||
        (pick.player_id ? `Player ${pick.player_id}` : "Unknown player");
      const position = metadata.position || "Unknown";
      if (!team || !Number.isInteger(Number(pick.pick_no)) || !Number.isInteger(Number(pick.round))) return [];
      return [{ pick: Number(pick.pick_no), round: Number(pick.round), roster: rosterId,
        player: String(pick.player_id ?? ""), name, position, keeper: Boolean(pick.is_keeper), team }];
    });
    return { id: String(draft.draft_id), type: draft.type || "draft", status: draft.status || "unknown",
      season: Number(draft.season), platform: "sleeper", provisional: draft.status !== "complete", picks: normalizedPicks };
  });
}

export async function fetchCurrentSeason(leagueId, { week, fetcher = fetch, playerIndex } = {}) {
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
  const firstWeek = positiveInteger(league.settings?.start_week) ?? 1;
  const regularWeeks = Math.max(0, (positiveInteger(league.settings?.playoff_week_start) ?? currentWeek + 1) - 1);
  const playoffReady = league.status === "post_season" || league.status === "complete" || currentWeek > regularWeeks;
  const transactionWeeks = Array.from({ length: Math.min(currentWeek, 22) + 1 }, (_, index) => index);
  const optionalRequests = [
    league.settings?.playoff_week_start && playoffReady ? fetchJSON(`league/${encodeURIComponent(id)}/winners_bracket`, fetcher) : Promise.resolve([]),
    league.settings?.playoff_week_start && playoffReady ? fetchJSON(`league/${encodeURIComponent(id)}/losers_bracket`, fetcher) : Promise.resolve([]),
    fetchJSON(`league/${encodeURIComponent(id)}/drafts`, fetcher),
    playerIndex ? Promise.resolve(playerIndex) : fetchJSON("players/nfl?active=true", fetcher),
    ...transactionWeeks.map((transactionWeek) => fetchJSON(`league/${encodeURIComponent(id)}/transactions/${transactionWeek}`, fetcher)),
  ];
  const firstMatchupWeek = Math.min(firstWeek, selectedWeek);
  const weekNumbers = Array.from({ length: currentWeek - firstMatchupWeek + 1 }, (_, index) => firstMatchupWeek + index);
  const [weekResults, optionalResults] = await Promise.all([
    Promise.allSettled(weekNumbers.map((matchupWeek) =>
      fetchJSON(`league/${encodeURIComponent(id)}/matchups/${matchupWeek}`, fetcher))),
    Promise.allSettled(optionalRequests),
  ]);
  const getOptional = (index, fallback) => optionalResults[index]?.status === "fulfilled" ? optionalResults[index].value : fallback;
  const winners = getOptional(0, []);
  const losers = getOptional(1, []);
  const rawDrafts = getOptional(2, []);
  const fetchedPlayerIndex = getOptional(3, playerIndex ?? {});
  const brackets = bracketMetadata(league, winners, losers);
  const weeks = [];
  const missingWeeks = [];
  const starterData = [];
  for (let index = 0; index < weekNumbers.length; index++) {
    const matchupWeek = weekNumbers[index];
    const result = weekResults[index];
    if (result.status !== "fulfilled" || !Array.isArray(result.value) || !result.value.length) {
      missingWeeks.push(matchupWeek);
      continue;
    }
    const normalized = normalizeMatchups(result.value, teams, matchupWeek, {
      currentWeek, leagueStatus: league.status, regularWeeks, brackets,
    });
    const starters = starterRows(result.value, fetchedPlayerIndex, matchupWeek, league.status, currentWeek, brackets);
    starterData.push(...starters.starters);
    weeks.push({ week: matchupWeek, matchups: normalized, starterScoresAvailable: starters.available,
      starterScorePairs: starters.scorePairs, missingStarterScores: starters.missingScores });
  }
  const draftMetadata = Array.isArray(rawDrafts) ? rawDrafts : [];
  const pickRequests = await Promise.allSettled(draftMetadata.map((draft) =>
    draft.draft_id ? fetchJSON(`draft/${encodeURIComponent(draft.draft_id)}/picks`, fetcher) : Promise.resolve([])));
  const drafts = normalizeDrafts(draftMetadata, pickRequests.map((result) =>
    result.status === "fulfilled" && Array.isArray(result.value) ? result.value : []), teams);
  const transactionResults = optionalResults.slice(4);
  const transactions = transactionResults.flatMap((result) =>
    result.status === "fulfilled" && Array.isArray(result.value) ? result.value : [])
    .filter((entry) => entry.status === "complete");
  const weekIndex = weeks.findIndex((entry) => entry.week === selectedWeek);
  const matchups = weekIndex >= 0 ? weeks[weekIndex].matchups : [];
  return {
    leagueId: id,
    leagueName: league.name || "Sleeper league",
    leagueStatus: league.status,
    season,
    currentWeek,
    week: selectedWeek,
    regularWeeks,
    teams: [...teams.values()].sort((a, b) => a.rosterId - b.rosterId),
    matchups,
    weeks,
    starters: starterData,
    drafts,
    brackets: { winners: Array.isArray(winners) ? winners : [], losers: Array.isArray(losers) ? losers : [] },
    transactions,
    playerIndex: fetchedPlayerIndex && typeof fetchedPlayerIndex === "object" ? fetchedPlayerIndex : {},
    coverage: {
      requestedWeeks: weekNumbers.length,
      fetchedWeeks: weeks.length,
      missingWeeks,
      starterScoresAvailable: weeks.filter((entry) => entry.starterScoresAvailable).length,
      starterScorePairs: weeks.reduce((sum, entry) => sum + entry.starterScorePairs, 0),
      missingStarterScores: weeks.reduce((sum, entry) => sum + entry.missingStarterScores, 0),
      draftCount: drafts.length,
      picks: drafts.reduce((sum, draft) => sum + draft.picks.length, 0),
      transactions: transactions.length,
      transactionWeeksRequested: transactionWeeks.length,
      transactionWeeksFetched: transactionResults.filter((result) => result.status === "fulfilled").length,
      draftsAvailable: optionalResults[2]?.status === "fulfilled",
      bracketDataAvailable: optionalResults[0]?.status === "fulfilled" && optionalResults[1]?.status === "fulfilled",
      playerMetadataAvailable: optionalResults[3]?.status === "fulfilled" &&
        Boolean(fetchedPlayerIndex && typeof fetchedPlayerIndex === "object" && Object.keys(fetchedPlayerIndex).length),
    },
  };
}

export function provisionalHistoryRows(current, historicalRows) {
  return current.teams.map((team) => {
    const owner = team.ownerId ? { id: `sleeper:${team.ownerId}`, name: team.managerName } :
      { id: `sleeper-roster:${current.leagueId}:${team.rosterId}`, name: team.managerName };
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

export function buildCurrentSeasonAnalytics(current, historicalRows) {
  const historyRows = provisionalHistoryRows(current, historicalRows);
  const teamByRoster = new Map(current.teams.map((team) => [team.rosterId,
    historyRows.find((row) => row.owner.id === (team.ownerId ? `sleeper:${team.ownerId}` :
      `sleeper-roster:${current.leagueId}:${team.rosterId}`))]));
  const games = [];
  let incompleteGames = 0;
  for (const week of current.weeks) {
    for (const matchup of week.matchups) {
      if (matchup.bye || matchup.teams.length !== 2) continue;
      const [home, away] = matchup.teams;
      if (!matchup.complete || home.score === null || away.score === null) {
        incompleteGames++;
        continue;
      }
      const homeTeam = teamByRoster.get(home.rosterId);
      const awayTeam = teamByRoster.get(away.rosterId);
      if (!homeTeam || !awayTeam) continue;
      const homeScore = Math.round(home.score * 100);
      const awayScore = Math.round(away.score * 100);
      const winner = matchup.winner === null ? null : teamByRoster.get(matchup.winner) ?? null;
      games.push({
        id: `sleeper:${current.season}:${week.week}:${[home.rosterId, away.rosterId].sort((a, b) => a - b).join(":")}`,
        season: current.season, week: week.week, platform: "sleeper", home: homeTeam, away: awayTeam,
        homeScore, awayScore, stage: matchup.stage, winner,
        margin: Math.abs(homeScore - awayScore), total: homeScore + awayScore,
        complete: true, provisional: true,
      });
    }
  }
  const starters = current.starters.flatMap((start) => {
    const team = teamByRoster.get(start.rosterId);
    return team ? [{ ...start, season: current.season, platform: "sleeper", team }] : [];
  });
  const drafts = current.drafts.map((draft) => ({
    ...draft,
    picks: draft.picks.flatMap((pick) => {
      const team = teamByRoster.get(pick.roster);
      return team ? [{ ...pick, team, provisional: true }] : [];
    }),
  }));
  const playoffTeams = [...new Set(current.brackets.winners.flatMap((match) =>
    [positiveInteger(match.t1), positiveInteger(match.t2)].filter(Boolean)))].flatMap((rosterId) => {
    const team = teamByRoster.get(rosterId);
    return team ? [team] : [];
  });
  return {
    historyRows,
    analytics: {
      games, starters, drafts,
      coverage: [{
        season: current.season, platform: "sleeper", provisional: true,
        regularWeeks: current.regularWeeks,
        regularGames: games.filter((game) => game.stage === "regular").length,
        playoffGames: games.filter((game) => game.stage === "playoff").length,
        excluded: incompleteGames,
        notes: [...(current.coverage.missingWeeks.length ? [`Missing weekly matchups for weeks ${current.coverage.missingWeeks.join(", ")}.`] : []),
          ...(incompleteGames ? [`${incompleteGames} incomplete or live matchups excluded from completed-game aggregates.`] : []),
          ...(current.coverage.missingStarterScores ? [`${current.coverage.missingStarterScores} missing starter scores excluded.`] : [])],
        playoffTeams,
      }],
    },
    acquisitions: starters.map((start) => ({ ...start, source: "unknown", reason: "untraced", event: null })),
  };
}
