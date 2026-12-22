"""Stage and validate a completed Sleeper season for a reviewable archive PR."""

import argparse
import csv
import json
import logging
import os
import shutil
import subprocess
import sys
import tempfile
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Optional

from get_sleeper_data import fetch_json

ROOT = Path(__file__).resolve().parents[1]
CONFIG = ROOT / ".github" / "sleeper-refresh.json"
SLEEPER_FILES = (
    "standings_all_seasons.csv",
    "crosswalk.csv",
    "matchups_all_seasons.csv",
    "champions.csv",
    "details.json",
    "acquisitions.json",
)


def load_config(path: Path = CONFIG) -> dict[str, Any]:
    config = json.loads(path.read_text(encoding="utf-8"))
    season = config.get("season")
    if not isinstance(season, int) or season < 2016:
        raise ValueError("Config season must be an integer NFL season year")
    try:
        date.fromisoformat(config["super_bowl_date"])
    except (KeyError, TypeError, ValueError) as error:
        raise ValueError("Config super_bowl_date must be YYYY-MM-DD") from error
    return config


def eligible_to_refresh(today: date, super_bowl_date: date) -> bool:
    return today >= super_bowl_date + timedelta(days=7)


def _mapping_key(row: dict[str, Any]) -> tuple[str, str, str, str]:
    return tuple(str(row.get(field, "")).strip() for field in
                 ("season", "league_id", "roster_id", "owner_id"))


def discover_completed_league(crosswalk: list[dict[str, str]], target_season: int,
                              fetcher: Callable[[str], Any] = fetch_json) -> tuple[dict[str, Any] | None, str]:
    if not crosswalk:
        raise ValueError("Cannot discover a league without an archived Sleeper crosswalk")
    seasons = [int(row["season"]) for row in crosswalk]
    latest_season = max(seasons)
    if target_season <= latest_season:
        return None, f"Season {target_season} is already archived (latest: {latest_season})"
    if target_season != latest_season + 1:
        raise ValueError(f"Refusing to skip seasons: archive ends at {latest_season}, target is {target_season}")
    latest_rows = [row for row in crosswalk if int(row["season"]) == latest_season]
    previous_ids = {row.get("league_id", "").strip() for row in latest_rows}
    if len(previous_ids) != 1 or not next(iter(previous_ids)).isdigit():
        raise ValueError("Latest archived season must map to exactly one numeric Sleeper league ID")
    previous_league_id = next(iter(previous_ids))
    owner_ids = sorted({row.get("owner_id", "").strip() for row in latest_rows
                        if row.get("owner_id", "").strip().isdigit()})
    if not owner_ids:
        raise ValueError("Latest archived season has no stable Sleeper owner IDs")

    candidates: dict[str, dict[str, Any]] = {}
    succeeded = 0
    for owner_id in owner_ids:
        leagues = fetcher(f"user/{owner_id}/leagues/nfl/{target_season}")
        if not isinstance(leagues, list):
            raise ValueError(f"Sleeper returned an invalid league list for owner {owner_id}")
        succeeded += 1
        for league in leagues:
            league_id = str(league.get("league_id", ""))
            if (not league_id.isdigit() or str(league.get("season")) != str(target_season) or
                    league.get("sport") != "nfl" or league.get("season_type") != "regular" or
                    str(league.get("previous_league_id") or "") != previous_league_id):
                continue
            candidate = candidates.setdefault(league_id, {"league": league, "owners": set()})
            candidate["owners"].add(owner_id)
    if succeeded == 0:
        raise RuntimeError("Sleeper did not return any owner league lists")
    if not candidates:
        return None, f"No {target_season} league continuing {previous_league_id} was found"
    ranked = sorted(candidates.items(), key=lambda item: (-len(item[1]["owners"]), item[0]))
    if len(ranked) > 1 and len(ranked[0][1]["owners"]) == len(ranked[1][1]["owners"]):
        raise ValueError("Multiple next-season leagues have equal archived-owner support")
    league_id, match = ranked[0]
    league = match["league"]
    if league.get("status") != "complete":
        return None, f"Sleeper league {league_id} is {league.get('status', 'unknown')}, not complete; retry next run"
    if int(league.get("total_rosters", 0)) <= 0:
        raise ValueError(f"Completed league {league_id} has no roster count")
    return league, f"Discovered {target_season} league {league_id} from {len(match['owners'])} archived owners"


def preserve_inheriting_owners(previous_rows: list[dict[str, str]], exported_rows: list[dict[str, str]]) -> int:
    overrides: dict[tuple[str, str, str, str], str] = {}
    for row in previous_rows:
        inherited = row.get("inheriting_owner", "").strip()
        if not inherited:
            continue
        key = _mapping_key(row)
        if key in overrides and overrides[key] != inherited:
            raise ValueError(f"Conflicting franchise overrides for {key}")
        overrides[key] = inherited
    found: set[tuple[str, str, str, str]] = set()
    seen: set[tuple[str, str, str, str]] = set()
    for row in exported_rows:
        key = _mapping_key(row)
        if key in seen:
            raise ValueError(f"Duplicate crosswalk identity: {key}")
        seen.add(key)
        if key in overrides:
            row["inheriting_owner"] = overrides[key]
            found.add(key)
    missing = set(overrides) - found
    if missing:
        raise ValueError(f"Could not preserve {len(missing)} franchise override(s): {sorted(missing)[:3]}")
    return len(found)


def read_csv(path: Path) -> list[dict[str, str]]:
    with path.open(newline="", encoding="utf-8") as handle:
        return list(csv.DictReader(handle))


def write_csv(path: Path, rows: list[dict[str, Any]]) -> None:
    if not rows:
        raise ValueError(f"Refusing to write an empty CSV: {path.name}")
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=list(rows[0]))
        writer.writeheader()
        writer.writerows(rows)


def _unique(rows: list[dict[str, Any]], key_fields: tuple[str, ...], label: str) -> None:
    keys = [tuple(str(row.get(field, "")) for field in key_fields) for row in rows]
    if len(keys) != len(set(keys)):
        raise ValueError(f"Duplicate {label} rows detected")


def validate_snapshot(directory: Path, target_season: int, league: dict[str, Any]) -> None:
    standings = read_csv(directory / "standings_all_seasons.csv")
    crosswalk = read_csv(directory / "crosswalk.csv")
    matchups = read_csv(directory / "matchups_all_seasons.csv")
    champions = read_csv(directory / "champions.csv")
    _unique(standings, ("season", "team"), "season/team standings")
    _unique(crosswalk, ("season", "team"), "season/team crosswalk")
    _unique(crosswalk, ("league_id", "roster_id"), "league/roster crosswalk")
    matchup_keys = [(row["season"], row["week"], *sorted((row["home_team"], row["away_team"])))
                    for row in matchups]
    if len(matchup_keys) != len(set(matchup_keys)):
        raise ValueError("Duplicate weekly matchup rows detected")
    _unique(champions, ("season",), "champion season")

    target_standings = [row for row in standings if int(row["season"]) == target_season]
    target_crosswalk = [row for row in crosswalk if int(row["season"]) == target_season]
    expected_rosters = int(league["total_rosters"])
    if len(target_standings) != expected_rosters or len(target_crosswalk) != expected_rosters:
        raise ValueError(f"Target season must contain {expected_rosters} standings and crosswalk rows")
    league_id = str(league["league_id"])
    if any(row["league_id"] != league_id for row in target_crosswalk):
        raise ValueError("Target crosswalk rows reference an unexpected league ID")
    roster_ids = {row["roster_id"] for row in target_crosswalk}
    if len(roster_ids) != expected_rosters or any(not row["owner_id"] for row in target_crosswalk):
        raise ValueError("Target crosswalk contains duplicate roster IDs or missing owner IDs")
    target_games = [row for row in matchups if int(row["season"]) == target_season]
    if not target_games:
        raise ValueError("Target season has no weekly matchup rows")
    if any(row["home_team"] == row["away_team"] for row in target_games):
        raise ValueError("Target season contains a team playing itself")
    podium = [row for row in champions if int(row["season"]) == target_season]
    if len(podium) != 1 or any(not podium[0].get(field, "").strip()
                               for field in ("champion", "runner_up", "third_place")):
        raise ValueError("Target season must have one fully resolved top-three champion row")

    details = json.loads((directory / "details.json").read_text(encoding="utf-8"))
    target_details = [row for row in details.get("seasons", []) if int(row["season"]) == target_season]
    if len(target_details) != 1 or str(target_details[0].get("leagueId")) != league_id:
        raise ValueError("Target season is missing or duplicated in details.json")
    detail = target_details[0]
    if not detail.get("starters") or not detail.get("drafts") or not detail.get("titleGames"):
        raise ValueError("Target season details must include starters, drafts, and title-bracket games")
    _unique([{"key": f"{week}:{roster}:{player}"} for week, roster, player, _ in detail["starters"]],
            ("key",), "starter detail")

    acquisitions = json.loads((directory / "acquisitions.json").read_text(encoding="utf-8"))
    target_acquisitions = [row for row in acquisitions.get("rows", []) if int(row["season"]) == target_season]
    if not target_acquisitions:
        raise ValueError("Target season has no acquisition evidence rows")
    _unique([{"key": f"{row['season']}:{row['week']}:{row['roster']}:{row['player']}"}
             for row in target_acquisitions], ("key",), "starter acquisition")
    if not any(int(row["season"]) == target_season for row in acquisitions.get("audit", [])):
        raise ValueError("Target season is missing from acquisitions audit")


def run_command(command: list[str], cwd: Path) -> None:
    logging.info("Running: %s", " ".join(command))
    subprocess.run(command, cwd=cwd, check=True)


def copy_repository_for_tests(repo_root: Path, candidate_root: Path) -> None:
    ignored = shutil.ignore_patterns(".git", ".venv", "_site", "__pycache__", ".env", ".env.*",
                                     ".sleeper-refresh-*")
    shutil.copytree(repo_root, candidate_root, ignore=ignored)


def run_candidate_tests(repo_root: Path, staged_sleeper: Path, candidate_root: Path,
                        command_runner: Callable[[list[str], Path], None] = run_command) -> None:
    copy_repository_for_tests(repo_root, candidate_root)
    candidate_data = candidate_root / "data" / "sleeper"
    shutil.rmtree(candidate_data)
    shutil.copytree(staged_sleeper, candidate_data)
    command_runner([sys.executable, "-m", "unittest", "discover", "-s", "scripts", "-p", "test_*.py"], candidate_root)
    tests = sorted(str(path) for path in (candidate_root / "src" / "fe").glob("*.test.mjs"))
    command_runner(["node", "--test", *tests], candidate_root)


def _write_github_outputs(path: Optional[str], values: dict[str, str]) -> None:
    if not path:
        return
    with Path(path).open("a", encoding="utf-8") as handle:
        for key, value in values.items():
            handle.write(f"{key}={value}\n")


def refresh(repo_root: Path = ROOT, config: Optional[dict[str, Any]] = None,
            today: Optional[date] = None, dry_run: bool = False,
            fetcher: Callable[[str], Any] = fetch_json,
            command_runner: Callable[[list[str], Path], None] = run_command,
            github_output: Optional[str] = None) -> dict[str, str]:
    config = config or load_config()
    season = int(config["season"])
    bowl_date = date.fromisoformat(config["super_bowl_date"])
    today = today or datetime.now(timezone.utc).date()
    if not eligible_to_refresh(today, bowl_date):
        result = {"changes": "false", "season": str(season),
                  "reason": f"Gate opens {bowl_date + timedelta(days=7)}"}
        _write_github_outputs(github_output, result)
        logging.info("Skipping refresh: %s", result["reason"])
        return result

    data_root = repo_root / "data"
    previous_crosswalk = read_csv(data_root / "sleeper" / "crosswalk.csv")
    league, reason = discover_completed_league(previous_crosswalk, season, fetcher)
    if league is None:
        result = {"changes": "false", "season": str(season), "reason": reason}
        _write_github_outputs(github_output, result)
        logging.info("Skipping refresh: %s", reason)
        return result

    previous_season = max(int(row["season"]) for row in previous_crosswalk)
    if str(league.get("previous_league_id") or "") != next(
            row["league_id"] for row in previous_crosswalk if int(row["season"]) == previous_season):
        raise ValueError("Discovered league does not continue the latest archived league")

    with tempfile.TemporaryDirectory(prefix=".sleeper-refresh-", dir=data_root) as temp:
        temp_root = Path(temp)
        staged_sleeper = temp_root / "data" / "sleeper"
        staged_espn = temp_root / "data" / "espn"
        staged_sleeper.mkdir(parents=True)
        staged_espn.mkdir(parents=True)
        shutil.copy2(data_root / "espn" / "acquisitions.json", staged_espn / "acquisitions.json")

        python = sys.executable
        scripts = repo_root / "scripts"
        command_runner([python, str(scripts / "get_sleeper_data.py"), "--league-id", str(league["league_id"]),
                        "--output-dir", str(staged_sleeper)], repo_root)
        exported_crosswalk = read_csv(staged_sleeper / "crosswalk.csv")
        preserved = preserve_inheriting_owners(previous_crosswalk, exported_crosswalk)
        write_csv(staged_sleeper / "crosswalk.csv", exported_crosswalk)
        logging.info("Preserved %s manual inheriting-owner override(s)", preserved)

        command_runner([python, str(scripts / "get_sleeper_details.py"), "--league-id", str(league["league_id"]),
                        "--data-dir", str(staged_sleeper)], repo_root)
        command_runner([python, str(scripts / "get_sleeper_acquisitions.py"), "--data-dir", str(staged_sleeper)], repo_root)
        validate_snapshot(staged_sleeper, season, league)

        candidate_root = temp_root / "candidate"
        run_candidate_tests(repo_root, staged_sleeper, candidate_root, command_runner)

        changed = [name for name in SLEEPER_FILES
                   if not (data_root / "sleeper" / name).exists() or
                   (data_root / "sleeper" / name).read_bytes() != (staged_sleeper / name).read_bytes()]
        if not changed or dry_run:
            result = {"changes": "false", "season": str(season),
                      "reason": "Dry run completed" if dry_run else "Validated snapshot is identical"}
            _write_github_outputs(github_output, result)
            logging.info("No files installed: %s", result["reason"])
            return result

        ready = temp_root / "ready-sleeper"
        backup = temp_root / "backup-sleeper"
        shutil.copytree(staged_sleeper, ready)
        target = data_root / "sleeper"
        os.replace(target, backup)
        try:
            os.replace(ready, target)
        except Exception:
            os.replace(backup, target)
            raise
        shutil.rmtree(backup)
        result = {"changes": "true", "season": str(season), "reason": f"Updated {len(changed)} validated Sleeper artifact(s)"}
        _write_github_outputs(github_output, result)
        logging.info("%s", result["reason"])
        return result


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, default=CONFIG)
    parser.add_argument("--repo-root", type=Path, default=ROOT)
    parser.add_argument("--dry-run", action="store_true", help="Run discovery, exports and validation without installing files")
    parser.add_argument("--github-output", help="Optional GITHUB_OUTPUT file to report changes and season")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(levelname)s: %(message)s")
    refresh(args.repo_root.resolve(), load_config(args.config), dry_run=args.dry_run,
            github_output=args.github_output)


if __name__ == "__main__":
    main()
