import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parseCSV, buildHistory, aggregate } from "./history.mjs";
import { buildAnalytics, selectGames, rivalries, suggestedRivalries, highlightGames, playerMVPs, playerPerformances, playoffResume } from "./analytics.mjs";
import { renderFeature } from "./features.mjs";
import { buildCurrentSeasonAnalytics } from "./sleeper-live.mjs";
import { renderAcquisitions } from "./acquisition-view.mjs";

const sources = await Promise.all(["espn", "sleeper"].map(async (platform) => {
  const [standings, crosswalk, matchups] = await Promise.all(["standings_all_seasons.csv", "crosswalk.csv", "matchups_all_seasons.csv"]
    .map(async (filename) => parseCSV(await readFile(new URL(`../../data/${platform}/${filename}`, import.meta.url), "utf8"))));
  return { platform, standings, crosswalk, matchups };
}));
const allHistory = buildHistory(sources);
const allDetails = JSON.parse(await readFile(new URL("../../data/sleeper/details.json", import.meta.url), "utf8"));
const history = allHistory.filter((row) => row.season <= 2025);
const historicalSources = sources.map((source) => ({
  ...source,
  standings: source.standings.filter((row) => Number(row.season) <= 2025),
  crosswalk: source.crosswalk.filter((row) => Number(row.season) <= 2025),
  matchups: source.matchups.filter((row) => Number(row.season) <= 2025),
}));
const details = { ...allDetails, seasons: allDetails.seasons.filter((season) => season.season <= 2025) };
const analytics = buildAnalytics(history, historicalSources, details);

test("completed-season weekly records reconcile; early ESPN data is usable", () => {
  assert.equal(analytics.coverage.length, 10);
  assert.equal(selectGames(analytics.games).length, 660);
  assert.equal(analytics.games.length, 704);
  assert.ok(analytics.games.every((game) => game.season <= 2025));
  for (const row of analytics.coverage) {
    assert.equal(row.regularGames, row.regularWeeks * 5);
    if (row.platform === "espn") {
      assert.equal(row.notes.length, 0);
      assert.equal(row.excluded, 16);
    }
  }
  const differences = analytics.coverage.flatMap((row) => row.notes);
  assert.equal(differences.length, 2);
  assert.ok(differences.some((note) => note.includes("1602.20")));
  assert.ok(differences.some((note) => note.includes("1456.42")));
});

test("full analytics accepts every exported completed season without duplicate games", () => {
  const expanded = buildAnalytics(allHistory, sources, allDetails);
  const expectedSeasons = new Set(allHistory.map((row) => row.season));
  assert.equal(expanded.coverage.length, expectedSeasons.size);
  assert.ok(expanded.games.length >= analytics.games.length);
  assert.equal(new Set(expanded.games.map((game) => game.id)).size, expanded.games.length);
  assert.equal(expanded.coverage.at(-1).season, Math.max(...expectedSeasons));
});

test("title-bracket wins exclude byes, third-place, fifth-place, and consolation games", () => {
  const titleGames = selectGames(analytics.games, "sleeper", "playoff");
  assert.equal(titleGames.length, 20);
  assert.equal(selectGames(analytics.games, "sleeper", "placement").length, 24);
  for (const meta of details.seasons) {
    const seasonGames = titleGames.filter((game) => game.season === meta.season);
    assert.equal(seasonGames.length, 5);
    assert.equal(new Set(seasonGames.flatMap((game) => [game.home, game.away])).size, 6);
    const champion = history.find((row) => row.season === meta.season && row.finalRank === 1);
    const championWins = seasonGames.filter((game) => game.winner === champion).length;
    assert.equal(championWins, champion.regularRank <= 2 ? 2 : 3);
    assert.equal(seasonGames.find((game) => game.week === meta.lastWeek).winner, champion);
  }
  const manager = history.find((row) => row.owner.name === "deschman").owner;
  const resume = playoffResume(manager.id, analytics.coverage, analytics.games);
  assert.ok(resume.appearances > 0);
  assert.equal(resume.wins, titleGames.filter((game) => game.winner.franchise.id === manager.id).length);
});

test("rivalry aggregation conserves games and scores under both identity modes", () => {
  const games = selectGames(analytics.games);
  for (const mode of ["franchise", "owner"]) {
    const pairs = rivalries(games, mode);
    assert.equal(pairs.reduce((sum, pair) => sum + pair.games.length, 0), games.length);
    assert.equal(pairs.reduce((sum, pair) => sum + pair.aPoints + pair.bPoints, 0),
      games.reduce((sum, game) => sum + game.total, 0));
    for (const pair of pairs) assert.equal(pair.aWins + pair.bWins + pair.ties, pair.games.length);
    const recommended = suggestedRivalries(pairs);
    const managers = recommended.flatMap((pair) => [pair.a.id, pair.b.id]);
    assert.equal(new Set(managers).size, managers.length);
    assert.ok(recommended.every((pair) => pair.games.length >= 4));
  }
});

test("highlights use exact hundredths, preserve ties, and distinguish both scoring teams", () => {
  const games = selectGames(analytics.games);
  const closest = highlightGames(games, "close")[0];
  assert.equal(closest.score, 10);
  assert.equal(closest.game.season, 2023);
  assert.equal(closest.game.week, 7);
  assert.equal(highlightGames(games, "score").length, games.length * 2);
  assert.ok(highlightGames(games, "low")[0].score >= 0);
  for (const category of ["score", "low", "close", "total", "blowout"]) {
    const entries = highlightGames(games, category);
    assert.ok(entries.every((entry) => Number.isInteger(entry.score)));
  }
  const tied = { ...games[0], homeScore: 10000, awayScore: 10000, margin: 0, total: 20000, winner: null };
  assert.equal(highlightGames([tied], "close").length, 0);
  assert.equal(rivalries([tied])[0].ties, 1);
});

test("starter MVPs conserve player scores, count real starts, and support manager/position/rate filters", () => {
  assert.equal(analytics.starters.length, 6225);
  const starters = analytics.starters.filter((entry) => entry.stage === "regular");
  const players = playerMVPs(starters);
  assert.equal(players.reduce((sum, player) => sum + player.starts, 0), starters.length);
  assert.equal(players.reduce((sum, player) => sum + player.points, 0), starters.reduce((sum, entry) => sum + entry.points, 0));
  assert.equal(players[0].name, "Josh Allen");
  assert.equal(players[0].points, 110502);
  assert.equal(players[0].starts, 48);
  const manager = starters[0].team.franchise.id;
  const filtered = playerMVPs(starters, "franchise", manager, "QB", 10, "average");
  assert.ok(filtered.length > 0);
  assert.ok(filtered.every((player) => player.position === "QB" && player.starts >= 10 && player.managers.length === 1));
  for (let i = 1; i < filtered.length; i++) assert.ok(filtered[i - 1].average >= filtered[i].average);
  assert.ok(analytics.starters.some((entry) => entry.stage === "bye"));
});

test("draft history contains 440 actual picks and retains the explicitly empty draft", () => {
  assert.equal(analytics.drafts.reduce((sum, draft) => sum + draft.picks.length, 0), 440);
  assert.equal(analytics.drafts.filter((draft) => !draft.picks.length).length, 1);
  assert.equal(analytics.drafts.filter((draft) => draft.season === 2022).reduce((sum, draft) => sum + draft.picks.length, 0), 290);
  assert.ok(analytics.drafts.every((draft) => draft.season <= 2025));
  const pick = analytics.drafts.find((draft) => draft.season === 2025).picks.find((pick) => pick.pick === 1);
  assert.equal(pick.name, "Ashton Jeanty");
  assert.equal(pick.team.owner.name, "RossMcCloskey");
});

test("single-game leaderboard retains separate starts, filters correctly, and does not mutate input", () => {
  const starters = analytics.starters.filter((entry) => entry.stage === "regular");
  const original = starters.map((entry) => `${entry.season}:${entry.week}:${entry.player}`);
  const ranked = playerPerformances(starters);
  assert.equal(ranked.length, starters.length);
  for (let index = 1; index < ranked.length; index++) assert.ok(ranked[index - 1].points >= ranked[index].points);
  assert.deepEqual(starters.map((entry) => `${entry.season}:${entry.week}:${entry.player}`), original);
  const first = ranked[0];
  const filtered = playerPerformances(starters, "owner", first.team.owner.id, first.position);
  assert.ok(filtered.length > 0);
  assert.ok(filtered.every((entry) => entry.team.owner.id === first.team.owner.id && entry.position === first.position));
  const sample = [
    { ...first, season: 2023, week: 1, points: 5000 },
    { ...first, season: 2024, week: 1, points: 5000 },
    { ...first, season: 2024, week: 2, points: 5000 },
    { ...first, season: 2025, week: 1, points: -100 },
  ];
  assert.deepEqual(playerPerformances(sample).map((entry) => [entry.season, entry.week]),
    [[2024, 2], [2024, 1], [2023, 1], [2025, 1]]);
});

test("single-game view shows top 50 plus cutoff ties, shared ranks, and no minimum-start filter", () => {
  const first = analytics.starters[0];
  const sample = Array.from({ length: 52 }, (_, index) => ({
    ...first, points: index < 49 ? 10000 - index : 5000, week: 1, season: 2025,
  }));
  const html = renderFeature("players", { rows: history, analytics: { ...analytics, starters: sample },
    mode: "franchise", era: "all", state: { scope: "regular", playerSort: "single", minStarts: "20",
      playerManager: "", position: "", game: "" } });
  assert.ok(html.includes("Single-game player performances"));
  assert.ok(!html.includes('id="minStarts"'));
  assert.equal((html.match(/<td>50<\/td>/g) ?? []).length, 3);
  assert.equal((html.match(/<tr>/g) ?? []).length, 53);
  assert.ok(html.includes("2025</td><td>1"));
});

test("championship resumes include all title years, finals, and finish extrema", () => {
  const caleb = aggregate(history).find((group) => group.name === "Cfenn33");
  assert.deepEqual(caleb.titleYears, [2016, 2020, 2023, 2024]);
  assert.equal(caleb.finals, 5);
  assert.equal(caleb.bestFinish, 1);
  assert.equal(caleb.worstFinish, 6);
});

test("malformed scores, duplicate games, missing games, and stale details fail visibly", () => {
  const duplicate = structuredClone(sources);
  duplicate[0].matchups.push(duplicate[0].matchups[0]);
  assert.throws(() => buildAnalytics(history, duplicate, details), /Duplicate matchup/);
  const missing = structuredClone(sources);
  missing[0].matchups.shift();
  assert.throws(() => buildAnalytics(history, missing, details), /do not reconcile/);
  const invalid = structuredClone(sources);
  invalid[0].matchups[0].home_score = "";
  assert.throws(() => buildAnalytics(history, invalid, details), /invalid weekly score/);
  const stale = structuredClone(details);
  stale.seasons.shift();
  assert.throws(() => buildAnalytics(history, sources, stale), /Missing Sleeper details/);
  const missingStarters = structuredClone(details);
  missingStarters.seasons[0].starters = [];
  assert.throws(() => buildAnalytics(history, sources, missingStarters), /Missing starter or draft/);
});

test("all feature views render for both eras and attribution modes without mutating data", () => {
  const before = JSON.stringify(analytics.drafts);
  for (const era of ["all", "espn", "sleeper"]) {
    for (const mode of ["franchise", "owner"]) {
      const state = { scope: "regular", category: "score", rivalA: "", rivalB: "", game: "",
        playerManager: "", position: "", minStarts: "1", playerSort: "points", draftSeason: "", draftManager: "", draftQuery: "" };
      for (const view of ["rivalries", "highlights", "awards", "players", "drafts", "audit"]) {
        const html = renderFeature(view, { rows: history.filter((row) => era === "all" || row.platform === era), analytics, state, era, mode });
        assert.ok(html.includes('id="view-title"'), `${era}:${mode}:${view}`);
        assert.ok(!html.includes("undefined"), `${era}:${mode}:${view}`);
      }
    }
  }
  assert.equal(JSON.stringify(analytics.drafts), before);
});

test("provisional current data flows into every compatible view with explicit coverage labels", () => {
  const mappings = sources.find((source) => source.platform === "sleeper").crosswalk
    .filter((row) => row.season === "2025").slice(0, 2);
  const teams = mappings.map((mapping, index) => ({
    rosterId: Number(mapping.roster_id), ownerId: mapping.owner_id, managerName: mapping.owner,
    name: `Current Team ${index + 1}`, wins: index ? 0 : 1, losses: index ? 1 : 0, ties: 0,
    pointsFor: index ? 100 : 120, pointsAgainst: index ? 120 : 100,
  }));
  const current = {
    leagueId: "current-league", season: 2026, currentWeek: 2, regularWeeks: 1,
    teams,
    weeks: [{ week: 1, matchups: [{ week: 1, teams: teams.map((team, index) => ({
      rosterId: team.rosterId, score: index ? 100 : 120,
    })), bye: false, stage: "regular", complete: true, winner: teams[0].rosterId }] }],
    starters: [{ week: 1, rosterId: teams[0].rosterId, player: "live-player", name: "Live Player",
      position: "RB", points: 12000, stage: "regular", provisional: true }],
    drafts: [{ id: "live-draft", type: "rookie", season: 2026, platform: "sleeper", status: "complete", provisional: true,
      picks: [{ pick: 1, roster: teams[0].rosterId, name: "Live Player", position: "RB", round: 1 }] }],
    brackets: { winners: [], losers: [] },
    coverage: { fetchedWeeks: 1, requestedWeeks: 2, missingWeeks: [2], picks: 1, transactions: 0,
      transactionWeeksFetched: 0, transactionWeeksRequested: 0, draftsAvailable: true,
      bracketDataAvailable: false, playerMetadataAvailable: true, missingStarterScores: 0, starterScorePairs: 1 },
  };
  const live = buildCurrentSeasonAnalytics(current, history);
  const combinedRows = [...history, ...live.historyRows];
  const combinedAnalytics = {
    ...analytics,
    games: [...analytics.games, ...live.analytics.games],
    starters: [...analytics.starters, ...live.analytics.starters],
    drafts: [...analytics.drafts, ...live.analytics.drafts],
    coverage: [...analytics.coverage, ...live.analytics.coverage],
  };
  const state = { scope: "regular", category: "score", rivalA: "", rivalB: "", game: "",
    playerManager: "", position: "", minStarts: "1", playerSort: "points", draftSeason: "",
    draftManager: "", draftQuery: "", acquisitionSeason: "", acquisitionManager: "", acquisitionScope: "regular" };
  const context = { rows: combinedRows, analytics: combinedAnalytics, state, mode: "franchise", era: "all",
    liveData: current, includeCurrent: true };

  for (const view of ["rivalries", "highlights", "awards", "players", "drafts", "audit"]) {
    const html = renderFeature(view, context);
    assert.ok(html.includes('id="view-title"'), view);
    assert.ok(html.includes("2026"), `${view} should identify the current season`);
    assert.ok(!html.includes("undefined"), view);
  }
  const rosterBuilding = renderAcquisitions({ ...context, acquisitions: live.acquisitions, tradeGrades: null });
  assert.match(rosterBuilding, /Unknown/);
  assert.match(rosterBuilding, /2026 starter points are included as Unknown/);
  assert.match(rosterBuilding, /120\.00/);
  assert.equal(aggregate(combinedRows, "franchise").some((group) => group.seasons.some((row) => row.provisional)), true);
});

test("Include current season is checked by default in the shared toolbar", async () => {
  const html = await readFile(new URL("../../index.html", import.meta.url), "utf8");
  assert.match(html, /id="includeCurrent" type="checkbox" checked/);
  assert.match(html, /Include current season/);
});
