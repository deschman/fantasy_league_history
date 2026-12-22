import test from "node:test";
import assert from "node:assert/strict";
import { buildCurrentSeasonAnalytics, discoverCurrentLeague, fetchCurrentSeason, provisionalHistoryRows } from "./sleeper-live.mjs";
import { renderCurrentMatchup } from "./current-matchup.mjs";

function response(data) {
  return { ok: true, json: async () => data };
}

function fixtures(matchups = [
  { roster_id: 1, matchup_id: 1, points: 100.25, custom_points: 0 },
  { roster_id: 2, matchup_id: 1, points: 92.5, custom_points: null },
  { roster_id: 3, matchup_id: null, points: 0 },
]) {
  const league = { league_id: "123", name: "Test League", sport: "nfl", season_type: "regular",
    season: "2026", status: "in_season", settings: { last_scored_leg: 1 } };
  const rosters = [1, 2, 3].map((rosterId) => ({
    roster_id: rosterId, owner_id: `owner-${rosterId}`,
    settings: { wins: rosterId, losses: 10 - rosterId, ties: 0, fpts: 1000 + rosterId,
      fpts_decimal: 5, fpts_against: 900, fpts_against_decimal: 25 },
  }));
  const users = rosters.map((roster) => ({ user_id: roster.owner_id, display_name: `Owner ${roster.roster_id}`,
    metadata: { team_name: `Team ${roster.roster_id}` } }));
  const paths = new Map([
    ["/league/123", league], ["/league/123/rosters", rosters], ["/league/123/users", users],
    ["/state/nfl", { league_season: "2026", season: "2026", week: 2, display_week: 2 }],
    ["/league/123/matchups/2", matchups], ["/league/123/matchups/1", matchups],
  ]);
  return { league, rosters, users, paths };
}

function mockFetch(paths) {
  const requested = [];
  const fetcher = async (url) => {
    const path = new URL(url).pathname.replace("/v1", "");
    requested.push(path);
    return paths.has(path) ? response(paths.get(path)) : { ok: false, status: 404 };
  };
  return { fetcher, requested };
}

test("fetches the current league, normalizes totals, current matchup and bye", async () => {
  const { paths } = fixtures();
  const { fetcher, requested } = mockFetch(paths);
  const current = await fetchCurrentSeason("123", { fetcher });
  assert.equal(current.season, 2026);
  assert.equal(current.week, 2);
  assert.equal(current.teams[0].pointsFor, 1001.05);
  assert.equal(current.teams[0].pointsAgainst, 900.25);
  assert.equal(current.teams[0].name, "Team 1");
  assert.equal(current.matchups.length, 2);
  assert.deepEqual(current.matchups[0].teams.map((team) => team.rosterId), [1, 2]);
  assert.equal(current.matchups[0].teams[0].score, 0, "custom zero overrides provider score");
  assert.equal(current.matchups[0].leader, 2);
  assert.equal(current.matchups[1].bye, true);
  assert.ok(requested.includes("/league/123/matchups/2"));
});

test("uses a selected past week and rejects a future week", async () => {
  const { paths } = fixtures();
  const { fetcher, requested } = mockFetch(paths);
  assert.equal((await fetchCurrentSeason("123", { week: 1, fetcher })).week, 1);
  assert.ok(requested.includes("/league/123/matchups/1"));
  await assert.rejects(fetchCurrentSeason("123", { week: 3, fetcher }), /Choose a week/);
});

test("fetches every scoring week, starter scores and current draft picks", async () => {
  const { paths, rosters } = fixtures();
  const entries = rosters.slice(0, 2).map((roster, index) => ({
    roster_id: roster.roster_id, matchup_id: 1, points: index ? 100 : 120,
    starters: [`player-${roster.roster_id}`], starters_points: [index ? 10 : 12],
  }));
  paths.set("/league/123/matchups/1", entries);
  paths.set("/league/123/matchups/2", entries);
  paths.set("/league/123/drafts", [{ draft_id: "draft-1", season: "2026", status: "complete", type: "snake" }]);
  paths.set("/draft/draft-1/picks", [{ roster_id: "1", pick_no: 1, round: 1, player_id: "player-1",
    metadata: { first_name: "Player", last_name: "One", position: "RB" }, is_keeper: false }]);
  const current = await fetchCurrentSeason("123", { fetcher: mockFetch(paths).fetcher,
    playerIndex: { "player-1": { full_name: "Player One", position: "RB" } } });
  assert.deepEqual(current.weeks.map((entry) => entry.week), [1, 2]);
  assert.equal(current.starters.length, 4);
  assert.equal(current.starters[0].name, "Player One");
  assert.equal(current.starters[0].points, 1200);
  assert.equal(current.drafts[0].picks[0].team.rosterId, 1);
  assert.equal(current.coverage.fetchedWeeks, 2);
  assert.equal(current.coverage.picks, 1);
});

test("supports active Sleeper leagues in post-season status", async () => {
  const { paths, league } = fixtures();
  paths.set("/league/123", { ...league, status: "post_season" });
  const current = await fetchCurrentSeason("123", { fetcher: mockFetch(paths).fetcher });
  assert.equal(current.leagueStatus, "post_season");
});

test("does not mark a playoff matchup complete before Sleeper confirms its bracket winner", async () => {
  const { paths, league } = fixtures([
    { roster_id: 1, matchup_id: 1, points: 100 },
    { roster_id: 2, matchup_id: 1, points: 90 },
  ]);
  paths.set("/league/123", { ...league, status: "post_season",
    settings: { ...league.settings, last_scored_leg: 1, playoff_week_start: 1 } });
  paths.set("/state/nfl", { league_season: "2026", season: "2026", week: 2, display_week: 2 });
  paths.set("/league/123/winners_bracket", [{ r: 1, t1: 1, t2: 2, w: null, l: null }]);
  paths.set("/league/123/losers_bracket", []);
  const current = await fetchCurrentSeason("123", { week: 1, fetcher: mockFetch(paths).fetcher,
    playerIndex: {} });
  assert.equal(current.matchups[0].stage, "playoff");
  assert.equal(current.matchups[0].leader, 1);
  assert.equal(current.matchups[0].complete, false);
});

test("discovers the active league from latest archived owners and league-chain ID", async () => {
  const { paths } = fixtures();
  const currentLeague = { league_id: "456", name: "Current League", season: "2026", sport: "nfl",
    season_type: "regular", status: "post_season", previous_league_id: "123", total_rosters: 10 };
  paths.set("/state/nfl", { league_season: "2026" });
  paths.set("/user/1/leagues/nfl/2026", [currentLeague]);
  paths.set("/user/2/leagues/nfl/2026", [currentLeague]);
  const crosswalk = [
    { season: "2024", league_id: "100", owner_id: "old-owner" },
    { season: "2025", league_id: "123", owner_id: "1" },
    { season: "2025", league_id: "123", owner_id: "2" },
  ];
  const discovered = await discoverCurrentLeague(crosswalk, { fetcher: mockFetch(paths).fetcher });
  assert.deepEqual(discovered, { leagueId: "456", season: 2026, archiveSeason: 2025, matchedOwners: 2 });
});

test("chooses the league joined by the most archived owners and rejects tied candidates", async () => {
  const { paths } = fixtures();
  const leagueA = { league_id: "456", season: "2026", sport: "nfl", season_type: "regular",
    status: "in_season", previous_league_id: "123" };
  const leagueB = { ...leagueA, league_id: "789", name: "Duplicate continuation" };
  paths.set("/state/nfl", { league_season: "2026" });
  paths.set("/user/1/leagues/nfl/2026", [leagueA]);
  paths.set("/user/2/leagues/nfl/2026", [leagueA, leagueB]);
  const crosswalk = [
    { season: "2025", league_id: "123", owner_id: "1" },
    { season: "2025", league_id: "123", owner_id: "2" },
  ];
  assert.equal((await discoverCurrentLeague(crosswalk, { fetcher: mockFetch(paths).fetcher })).leagueId, "456");
  paths.set("/user/1/leagues/nfl/2026", [leagueA, leagueB]);
  await assert.rejects(discoverCurrentLeague(crosswalk, { fetcher: mockFetch(paths).fetcher }), /ambiguous/);
});

test("reports when no active league continues the latest archived season", async () => {
  const { paths } = fixtures();
  paths.set("/state/nfl", { league_season: "2026" });
  paths.set("/user/1/leagues/nfl/2026", []);
  const crosswalk = [{ season: "2025", league_id: "123", owner_id: "1" }];
  await assert.rejects(discoverCurrentLeague(crosswalk, { fetcher: mockFetch(paths).fetcher }), /Could not find a 2026/);
});

test("validates league IDs, response identity and duplicate rosters", async () => {
  await assert.rejects(fetchCurrentSeason("abc", { fetcher: async () => response({}) }), /numeric/);
  const wrongLeague = fixtures();
  wrongLeague.paths.set("/league/123", { ...wrongLeague.league, league_id: "456" });
  await assert.rejects(fetchCurrentSeason("123", { fetcher: mockFetch(wrongLeague.paths).fetcher }), /find that league/);
  const duplicate = fixtures();
  duplicate.paths.set("/league/123/rosters", [...duplicate.rosters, duplicate.rosters[0]]);
  await assert.rejects(fetchCurrentSeason("123", { fetcher: mockFetch(duplicate.paths).fetcher }), /duplicate roster/);
});

test("rejects malformed or oversized weekly matchups and preserves missing scores", async () => {
  const tooManyTeams = fixtures([
    { roster_id: 1, matchup_id: 4, points: 1 },
    { roster_id: 2, matchup_id: 4, points: 1 },
    { roster_id: 3, matchup_id: 4, points: 1 },
  ]);
  await assert.rejects(fetchCurrentSeason("123", { fetcher: mockFetch(tooManyTeams.paths).fetcher }), /more than two/);
  const partial = fixtures([
    { roster_id: 1, matchup_id: 1, points: null },
    { roster_id: 2, matchup_id: 1, points: 10 },
  ]);
  const current = await fetchCurrentSeason("123", { fetcher: mockFetch(partial.paths).fetcher });
  assert.equal(current.matchups[0].teams[0].score, null);
  assert.equal(current.matchups[0].leader, null);
});

test("provisional rows join stable Sleeper owners and retain unowned roster totals", () => {
  const current = { leagueId: "league-2026", season: 2026, teams: [{ rosterId: 1, ownerId: "owner-1",
    managerName: "Renamed", name: "New team", wins: 3, losses: 2, ties: 1, pointsFor: 800, pointsAgainst: 750 },
  { rosterId: 2, ownerId: null, managerName: "Open Roster", name: "Open Team", wins: 1, losses: 4, ties: 0,
    pointsFor: 500, pointsAgainst: 650 }] };
  const historical = [{ season: 2025, owner: { id: "sleeper:owner-1", name: "Prior name" },
    franchise: { id: "franchise:legacy", name: "Legacy franchise" } }];
  const [row, unowned] = provisionalHistoryRows(current, historical);
  assert.equal(row.owner.id, "sleeper:owner-1");
  assert.equal(row.owner.name, "Renamed");
  assert.equal(row.franchise.id, "franchise:legacy");
  assert.equal(row.finalRank, null);
  assert.equal(row.provisional, true);
  assert.equal(unowned.owner.id, "sleeper-roster:league-2026:2");
  assert.equal(unowned.franchise.id, unowned.owner.id);
  assert.equal(unowned.wins, 1);
});

test("provisional analytics include completed games, starters, drafts and unknown acquisition sources", () => {
  const current = {
    leagueId: "league-2026", season: 2026, regularWeeks: 1,
    teams: [
      { rosterId: 1, ownerId: "owner-1", managerName: "Owner 1", name: "Team 1", wins: 1, losses: 0,
        ties: 0, pointsFor: 120, pointsAgainst: 100 },
      { rosterId: 2, ownerId: "owner-2", managerName: "Owner 2", name: "Team 2", wins: 0, losses: 1,
        ties: 0, pointsFor: 100, pointsAgainst: 120 },
    ],
    weeks: [{ week: 1, matchups: [{ week: 1, teams: [
      { rosterId: 1, score: 120 }, { rosterId: 2, score: 100 },
    ], bye: false, stage: "regular", complete: true, winner: 1 }] }],
    starters: [{ week: 1, rosterId: 1, player: "p1", name: "Player One", position: "RB", points: 12000,
      stage: "regular", provisional: true }],
    drafts: [{ id: "draft-1", season: 2026, platform: "sleeper", provisional: true,
      picks: [{ pick: 1, roster: 1, name: "Player One", position: "RB" }] }],
    brackets: { winners: [], losers: [] },
    coverage: { fetchedWeeks: 1, requestedWeeks: 2, missingWeeks: [2], picks: 1, transactions: 0,
      missingStarterScores: 0 },
  };
  const result = buildCurrentSeasonAnalytics(current, []);
  assert.equal(result.analytics.games.length, 1);
  assert.equal(result.analytics.games[0].winner.owner.id, "sleeper:owner-1");
  assert.equal(result.analytics.starters[0].team.owner.id, "sleeper:owner-1");
  assert.equal(result.analytics.drafts[0].picks[0].team.owner.id, "sleeper:owner-1");
  assert.equal(result.acquisitions[0].source, "unknown");
  assert.equal(result.analytics.coverage[0].provisional, true);
  assert.match(result.analytics.coverage[0].notes[0], /Missing weekly matchups/);
});

test("current matchup view escapes league data and labels failed refreshes as stale", () => {
  const html = renderCurrentMatchup({
    liveData: { leagueId: "123", leagueName: "<League>", leagueStatus: "in_season", archiveSeason: 2025,
      matchedOwners: 10,
      season: 2026, currentWeek: 2, week: 2, teams: [{ rosterId: 1, name: "<Team>", managerName: "Owner",
        wins: 1, losses: 0, ties: 0, pointsFor: 100, pointsAgainst: 90 }],
      matchups: [{ id: "bye:1", week: 2, teams: [{ rosterId: 1, name: "<Team>", managerName: "Owner",
        wins: 1, losses: 0, ties: 0, pointsFor: 100, pointsAgainst: 90, score: null }], bye: true, leader: null }] },
    liveLoading: false, liveError: "Network unavailable", liveFetchedAt: "2026-12-22T12:00:00.000Z",
    liveWeek: "2",
  });
  assert.match(html, /&lt;League&gt;/);
  assert.match(html, /&lt;Team&gt;/);
  assert.match(html, /Refresh failed\. Showing the last successful Sleeper response/);
  assert.match(html, /Matched to the 2025 archive using 10 known league members/);
  assert.doesNotMatch(html, /<League>|<Team>/);
});

test("current matchup view offers discovery without an ID field", () => {
  const html = renderCurrentMatchup({ liveData: null, liveLoading: false, liveError: "", liveFetchedAt: "", liveWeek: "" });
  assert.match(html, /Find current league/);
  assert.match(html, /data-refresh-live/);
  assert.doesNotMatch(html, /liveLeagueId|Paste the league ID|type="text"/);
});
