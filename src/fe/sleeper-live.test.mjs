import test from "node:test";
import assert from "node:assert/strict";
import { discoverCurrentLeague, fetchCurrentSeason, provisionalHistoryRows } from "./sleeper-live.mjs";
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

test("supports active Sleeper leagues in post-season status", async () => {
  const { paths, league } = fixtures();
  paths.set("/league/123", { ...league, status: "post_season" });
  const current = await fetchCurrentSeason("123", { fetcher: mockFetch(paths).fetcher });
  assert.equal(current.leagueStatus, "post_season");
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

test("provisional rows join stable Sleeper owners and leave final placement unknown", () => {
  const current = { season: 2026, teams: [{ ownerId: "owner-1", managerName: "Renamed", name: "New team",
    wins: 3, losses: 2, ties: 1, pointsFor: 800, pointsAgainst: 750 }] };
  const historical = [{ season: 2025, owner: { id: "sleeper:owner-1", name: "Prior name" },
    franchise: { id: "franchise:legacy", name: "Legacy franchise" } }];
  const [row] = provisionalHistoryRows(current, historical);
  assert.equal(row.owner.id, "sleeper:owner-1");
  assert.equal(row.owner.name, "Renamed");
  assert.equal(row.franchise.id, "franchise:legacy");
  assert.equal(row.finalRank, null);
  assert.equal(row.provisional, true);
  assert.deepEqual(provisionalHistoryRows({ ...current, teams: [{ ...current.teams[0], ownerId: null }] }, historical), []);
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
