import { escapeHTML as e, number, sectionHeading } from "./ui.mjs";

function score(value) {
  return value === null || value === undefined ? "—" : number(value, 2);
}

function matchupCard(matchup, week, currentWeek) {
  const status = matchup.bye ? "BYE" : week === currentWeek ? "CURRENT WEEK" : "PAST WEEK";
  const [first, second] = matchup.teams;
  const winner = matchup.leader === null ? null : matchup.teams.find((team) => team.rosterId === matchup.leader);
  return `<article class="live-matchup ${matchup.bye ? "bye" : ""}">
    <div class="card-top"><span class="eyebrow accent">WEEK ${week}</span><span class="live-status">${status}</span></div>
    <div class="scoreboard ${matchup.bye ? "single-team" : ""}">
      ${[first, second].filter(Boolean).map((team) => `<div><h3>${e(team.name)}</h3><p>${e(team.managerName)}</p>
        <strong>${score(team.score)}</strong><small>Season record ${team.wins}-${team.losses}${team.ties ? `-${team.ties}` : ""}</small></div>`)
        .join('<span class="versus">VS</span>')}
    </div>
    <p class="live-result">${matchup.bye ? "No opponent scheduled this week." : winner ? `${e(winner.name)} currently leads.` :
      first.score === null || second.score === null ? "Waiting for both scores." : "The matchup is tied."}</p>
  </article>`;
}

export function renderCurrentMatchup({ liveData, liveLoading, liveError, liveFetchedAt, liveWeek }) {
  const setup = `<div class="live-config"><p>We’ll find the current league from the latest archived Sleeper season and its known members.</p>
    <button type="button" class="primary-button" data-refresh-live="true" ${liveLoading ? "disabled" : ""}>
      ${liveLoading ? "Finding league…" : liveData ? "Refresh current data" : "Find current league"}</button>
  </div><p class="section-footnote">This uses Sleeper’s read-only API. No league ID, login, or password is needed.</p>`;
  const error = liveError ? `<p class="live-error" role="alert">${e(liveError)}</p>` : "";
  if (!liveData) return sectionHeading("SLEEPER · LIVE DATA", "Current matchup", "Discover the current season and inspect weekly scores. LLM-generated narrative is not enabled yet.") +
    setup + error + (liveLoading ? '<p class="empty" role="status">Finding your league and loading matchup data…</p>' :
      '<p class="empty">Open this tab to find and load the current Sleeper season.</p>');

  const week = Number(liveLoading ? liveData.week : liveWeek || liveData.week);
  const matchups = liveData.matchups;
  const teamRows = [...liveData.teams].sort((a, b) => b.wins - a.wins ||
    ((b.wins + b.ties / 2) / (b.wins + b.losses + b.ties || 1)) -
      ((a.wins + a.ties / 2) / (a.wins + a.losses + a.ties || 1)) || b.pointsFor - a.pointsFor);
  const refreshed = liveFetchedAt ? new Date(liveFetchedAt).toLocaleString() : "Not refreshed in this session";
  return sectionHeading("SLEEPER · LIVE DATA", "Current matchup", "Weekly scores and season-to-date records, refreshed on demand. LLM-generated narrative is not enabled yet.") +
    setup + error +
    (liveError ? `<p class="coverage-note">Refresh failed. Showing the last successful Sleeper response from ${e(refreshed)}.</p>` : "") +
    `<div class="season-banner live-banner"><div><span class="eyebrow accent">${liveLoading ? "REFRESHING" :
      liveData.leagueStatus === "complete" ? "SEASON COMPLETE" : "CURRENT SEASON"}</span>
      <h3>${e(liveData.leagueName)}</h3><p>${liveData.season} season · week ${week} of ${liveData.currentWeek} · refreshed ${e(refreshed)}</p>
      <p>Matched to the ${liveData.archiveSeason} archive using ${liveData.matchedOwners} known league members.</p></div>
      <span class="platform sleeper">SLEEPER</span></div>
    ${liveLoading ? '<p class="coverage-note" role="status">Refreshing current league data… Previous results remain visible.</p>' : ""}
    <div class="feature-controls live-controls"><label for="liveWeek">Scoring period
      <select id="liveWeek" ${liveLoading ? "disabled" : ""}>${Array.from({ length: liveData.currentWeek }, (_, index) => index + 1)
        .map((value) => `<option value="${value}" ${value === week ? "selected" : ""}>Week ${value}${value === liveData.currentWeek ? " · current" : ""}</option>`).join("")}</select>
    </label><p class="section-footnote">Current-week scores may change during games. Past periods use Sleeper’s recorded matchup scores.</p></div>
    <div class="live-matchups">${matchups.length ? matchups.map((matchup) => matchupCard(matchup, week, liveData.currentWeek)).join("") :
      '<p class="empty">Sleeper has no matchup entries for this week yet.</p>'}</div>
    <h3 class="live-table-title">${liveData.season} season-to-date standings <span>PROVISIONAL</span></h3>
    <p class="section-footnote">Records and points are the current Sleeper roster totals; playoff placements are not included.</p>
    <div class="table-scroll"><table><caption class="sr-only">Current-season provisional standings</caption><thead><tr>
      <th>Team / manager</th><th>Record</th><th>PF</th><th>PA</th></tr></thead><tbody>${teamRows.map((team) => `<tr>
      <td><strong>${e(team.name)}</strong><small>${e(team.managerName)}</small></td>
      <td>${team.wins}-${team.losses}${team.ties ? `-${team.ties}` : ""}</td><td>${number(team.pointsFor, 2)}</td><td>${number(team.pointsAgainst, 2)}</td></tr>`).join("")}</tbody></table></div>`;
}
