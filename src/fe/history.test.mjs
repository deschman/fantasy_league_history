import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parseCSV, buildHistory, aggregate, sortStandings, seasonPodiums } from "./history.mjs";

async function loadCSV(platform, filename) {
  return parseCSV(await readFile(new URL(`../../data/${platform}/${filename}`, import.meta.url), "utf8"));
}

const sources = await Promise.all(["espn", "sleeper"].map(async (platform) => ({
  platform,
  standings: await loadCSV(platform, "standings_all_seasons.csv"),
  crosswalk: await loadCSV(platform, "crosswalk.csv"),
})));
const history = buildHistory(sources);
const historicalHistory = history.filter((row) => row.season <= 2025);

test("CSV handles commas, escaped quotes, CRLF, BOM, newlines and empty values", () => {
  assert.deepEqual(parseCSV('\uFEFFname,note,empty\r\n"Team, one","A ""quote""\nmore",\r\n'), [
    { name: "Team, one", note: 'A "quote"\nmore', empty: "" },
  ]);
  assert.throws(() => parseCSV('a,b\n"unfinished,b'), /Unclosed/);
  assert.throws(() => parseCSV("a,b\n1,2,3"), /number of columns/);
  assert.throws(() => parseCSV("a,a\n1,2"), /Duplicate/);
});

test("real data combines one complete league row per archived season and team", () => {
  const seasons = [...new Set(history.map((row) => row.season))].sort((a, b) => a - b);
  assert.equal(history.length, sources.reduce((sum, source) => sum + source.standings.length, 0));
  assert.deepEqual(seasons, Array.from({ length: seasons.at(-1) - seasons[0] + 1 }, (_, i) => seasons[0] + i));
  assert.equal(history.filter((row) => row.platform === "espn").length, 60);
  assert.ok(history.filter((row) => row.platform === "sleeper").length >= 40);
  assert.ok(history.some((row) => row.team === "Slingin' Penix, Kickin' D"));
});

test("Zane is joined across platforms with the corrected crosswalk", () => {
  assert.ok(sources[0].crosswalk.every((row) => row.owner !== "ZaneThirty"));
  const zane = aggregate(historicalHistory).find((group) => group.name === "ZaneThiry");
  assert.equal(zane.seasons.length, 10);
  assert.equal(zane.titles, 2);
  assert.equal(zane.id, "sleeper:842532544766418944");
});

test("franchise inheritance changes attribution without changing league totals", () => {
  const franchises = aggregate(historicalHistory, "franchise");
  const owners = aggregate(historicalHistory, "owner");
  const rossFranchise = franchises.find((group) => group.name === "RossMcCloskey");
  const rossOwner = owners.find((group) => group.name === "RossMcCloskey");
  assert.equal(rossFranchise.seasons.length, 10);
  assert.equal(rossOwner.seasons.length, 6);
  assert.equal(rossFranchise.titles, 1);
  assert.equal(rossOwner.titles, 0);
  assert.equal(owners.find((group) => group.name === "Jordan").titles, 1);
  assert.equal(franchises.find((group) => group.name === "xNioiNx").seasons.length, 10);
  assert.equal(franchises.length, new Set(history.map((row) => row.franchise.id)).size);
  assert.equal(owners.length, new Set(history.map((row) => row.owner.id)).size);
  for (const metric of ["wins", "losses", "ties", "pointsFor", "pointsAgainst", "titles"]) {
    const sum = (groups) => groups.reduce((total, row) => total + row[metric], 0);
    assert.ok(Math.abs(sum(franchises) - sum(owners)) < 0.000001, metric);
  }
});

test("adding an inheriting owner merges franchises without merging actual owners", () => {
  const updated = structuredClone(sources).map((source) => ({
    ...source,
    standings: source.standings.filter((row) => Number(row.season) <= 2025),
    crosswalk: source.crosswalk.filter((row) => Number(row.season) <= 2025),
  }));
  const gcMappings = updated.find((source) => source.platform === "espn").crosswalk
    .filter((row) => row.owner === "GC");
  assert.equal(gcMappings.length, 3);
  for (const mapping of gcMappings) mapping.inheriting_owner = "";
  const before = buildHistory(updated);
  const beforeFranchises = aggregate(before, "franchise");
  const gc = beforeFranchises.find((group) => group.name === "GC");
  const trevor = beforeFranchises.find((group) => group.name === "trevriley04");

  for (const mapping of gcMappings) mapping.inheriting_owner = "trevriley04";
  const after = buildHistory(updated);
  const afterFranchises = aggregate(after, "franchise");
  const combined = afterFranchises.find((group) => group.name === "trevriley04");

  assert.equal(afterFranchises.length, beforeFranchises.length - 1);
  assert.ok(!afterFranchises.some((group) => group.name === "GC"));
  assert.equal(combined.seasons.length, trevor.seasons.length + gc.seasons.length);
  for (const metric of ["wins", "losses", "ties", "pointsFor", "pointsAgainst", "titles", "podiums"]) {
    assert.ok(Math.abs(combined[metric] - trevor[metric] - gc[metric]) < 0.000001, metric);
  }
  const ownerResults = (rows) => aggregate(rows, "owner").map((group) => ({
    ...group,
    seasons: group.seasons.map(({ franchise, ...season }) => season),
  }));
  assert.deepEqual(ownerResults(after), ownerResults(before));
  for (const row of after.filter((entry) => entry.owner.name === "GC")) {
    assert.equal(row.franchise.id, trevor.id);
    assert.equal(row.owner.name, "GC");
  }
});

test("all podiums match the champion CSVs across both sources", async () => {
  const podiums = seasonPodiums(history);
  assert.equal(podiums.length, new Set(history.map((row) => row.season)).size);
  assert.equal(podiums[0].season, Math.max(...history.map((row) => row.season)));
  for (const platform of ["espn", "sleeper"]) {
    for (const champion of await loadCSV(platform, "champions.csv")) {
      const { podium } = podiums.find((entry) => entry.season === Number(champion.season));
      for (const [index, field] of ["champion", "runner_up", "third_place"].entries()) {
        assert.equal(podium[index].team, champion[field].trim(), `${champion.season} ${field}`);
      }
    }
  }
  assert.equal(aggregate(history).reduce((sum, group) => sum + group.titles, 0), podiums.length);
});

test("standings metrics sort correctly without mutating their input", () => {
  const groups = aggregate(history);
  const original = groups.map((group) => group.id);
  for (const metric of ["wins", "winPercentage", "pointsFor", "pointsAgainst", "titles", "finals", "podiums", "averageFinish"]) {
    const sorted = sortStandings(groups, metric);
    for (let i = 1; i < sorted.length; i++) {
      assert.ok(metric === "averageFinish" ? sorted[i - 1][metric] <= sorted[i][metric] : sorted[i - 1][metric] >= sorted[i][metric]);
    }
  }
  assert.deepEqual(groups.map((group) => group.id), original);
  assert.throws(() => sortStandings(groups, "bad"), /Unknown/);
});

test("missing and invalid data fail explicitly, not as mock or zero totals", () => {
  const missing = structuredClone(sources);
  missing[0].crosswalk.shift();
  assert.throws(() => buildHistory(missing), /Missing espn crosswalk/);
  const bad = structuredClone(sources);
  bad[0].standings[0].wins = "oops";
  assert.throws(() => buildHistory(bad), /Invalid wins/);
  bad[0].standings[0].wins = "";
  assert.throws(() => buildHistory(bad), /Missing wins/);
  const duplicate = structuredClone(sources);
  duplicate[0].crosswalk.push(duplicate[0].crosswalk[0]);
  assert.throws(() => buildHistory(duplicate), /Duplicate crosswalk/);
});

test("win percentage counts ties as half a win; unknown finishes stay unknown", () => {
  const sample = { ...history[0], wins: 3, losses: 2, ties: 1, finalRank: null };
  const [group] = aggregate([sample]);
  assert.equal(group.winPercentage, 3.5 / 6);
  assert.equal(group.averageFinish, null);
  assert.equal(group.titles, 0);
  assert.equal(group.podiums, 0);
  assert.deepEqual(seasonPodiums([sample])[0].podium, [null, null, null]);
});

test("renamed Sleeper users stay joined by stable owner ID", () => {
  const renamed = structuredClone(sources);
  const mapping = renamed[1].crosswalk.find((row) => row.owner === "ZaneThiry" && row.season === "2025");
  mapping.owner = "NewZaneName";
  const renamedHistory = buildHistory(renamed);
  const zane = aggregate(renamedHistory).find((group) => group.name === "NewZaneName");
  assert.equal(zane.seasons.length, renamedHistory.filter((row) => row.owner.id === zane.id).length);
});
