import csv
import json
import tempfile
import unittest
from datetime import date
from pathlib import Path
from unittest.mock import patch

import harden_sleeper_archive as harden


class DateGateTests(unittest.TestCase):
    def test_gate_opens_on_super_bowl_plus_seven_calendar_days(self):
        bowl = date(2027, 2, 14)
        self.assertFalse(harden.eligible_to_refresh(date(2027, 2, 20), bowl))
        self.assertTrue(harden.eligible_to_refresh(date(2027, 2, 21), bowl))
        self.assertTrue(harden.eligible_to_refresh(date(2027, 3, 1), bowl))

    def test_config_has_valid_season_and_date(self):
        config = harden.load_config(harden.CONFIG)
        self.assertEqual(config["season"], 2026)
        self.assertEqual(date.fromisoformat(config["super_bowl_date"]), date(2027, 2, 14))


class DiscoveryTests(unittest.TestCase):
    def setUp(self):
        self.crosswalk = [
            {"season": "2025", "league_id": "100", "roster_id": "1", "owner_id": "101"},
            {"season": "2025", "league_id": "100", "roster_id": "2", "owner_id": "202"},
        ]
        self.league = {"league_id": "200", "season": "2026", "previous_league_id": "100",
                       "sport": "nfl", "season_type": "regular", "status": "complete", "total_rosters": 2}

    def test_discovers_unique_complete_continuation_from_stable_owners(self):
        calls = []

        def fetch(path):
            calls.append(path)
            if path.endswith("/101/leagues/nfl/2026") or path.endswith("/202/leagues/nfl/2026"):
                return [self.league]
            raise AssertionError(path)

        league, reason = harden.discover_completed_league(self.crosswalk, 2026, fetch)
        self.assertEqual(league["league_id"], "200")
        self.assertIn("2 archived owners", reason)
        self.assertEqual(len(calls), 2)

    def test_waits_until_league_status_is_complete(self):
        def fetch(_path):
            return [{**self.league, "status": "post_season"}]

        league, reason = harden.discover_completed_league(self.crosswalk, 2026, fetch)
        self.assertIsNone(league)
        self.assertIn("not complete", reason)

    def test_rejects_wrong_chain_and_ambiguous_continuations(self):
        def wrong_chain(_path):
            return [{**self.league, "previous_league_id": "unrelated"}]

        league, _ = harden.discover_completed_league(self.crosswalk, 2026, wrong_chain)
        self.assertIsNone(league)

        other = {**self.league, "league_id": "300"}

        def ambiguous(path):
            return [self.league] if path.endswith("/101/leagues/nfl/2026") else [other]

        with self.assertRaisesRegex(ValueError, "equal archived-owner support"):
            harden.discover_completed_league(self.crosswalk, 2026, ambiguous)

    def test_already_archived_season_is_a_noop(self):
        league, reason = harden.discover_completed_league(
            [*self.crosswalk, {"season": "2026", "league_id": "200", "roster_id": "1", "owner_id": "101"}],
            2026, lambda _path: self.fail("must not call Sleeper"))
        self.assertIsNone(league)
        self.assertIn("already archived", reason)


class OverrideAndValidationTests(unittest.TestCase):
    def test_preserves_overrides_by_season_league_roster_owner_identity(self):
        previous = [{"season": "2024", "league_id": "l24", "roster_id": "4", "owner_id": "44",
                     "inheriting_owner": "successor"}]
        exported = [{"season": "2024", "league_id": "l24", "roster_id": "4", "owner_id": "44",
                     "team": "Renamed Team", "inheriting_owner": ""}]
        self.assertEqual(harden.preserve_inheriting_owners(previous, exported), 1)
        self.assertEqual(exported[0]["inheriting_owner"], "successor")

    def test_missing_or_conflicting_overrides_fail_closed(self):
        previous = [{"season": "2024", "league_id": "l24", "roster_id": "4", "owner_id": "44",
                     "inheriting_owner": "successor"}]
        with self.assertRaisesRegex(ValueError, "Could not preserve"):
            harden.preserve_inheriting_owners(previous, [])
        conflicting = previous + [{**previous[0], "inheriting_owner": "different"}]
        with self.assertRaisesRegex(ValueError, "Conflicting"):
            harden.preserve_inheriting_owners(conflicting, [dict(previous[0])])

    @staticmethod
    def write_snapshot(directory: Path):
        directory.mkdir(parents=True, exist_ok=True)
        harden.write_csv(directory / "standings_all_seasons.csv", [
            {"season": 2026, "team": "A", "wins": 1}, {"season": 2026, "team": "B", "wins": 0},
        ])
        harden.write_csv(directory / "crosswalk.csv", [
            {"season": 2026, "team": "A", "league_id": "l26", "roster_id": 1, "owner_id": "101", "inheriting_owner": ""},
            {"season": 2026, "team": "B", "league_id": "l26", "roster_id": 2, "owner_id": "202", "inheriting_owner": ""},
        ])
        harden.write_csv(directory / "matchups_all_seasons.csv", [
            {"season": 2026, "week": 1, "home_team": "A", "home_score": 100, "away_team": "B", "away_score": 90},
        ])
        harden.write_csv(directory / "champions.csv", [
            {"season": 2026, "champion": "A", "runner_up": "B", "third_place": "A"},
        ])
        (directory / "details.json").write_text(json.dumps({"seasons": [{
            "season": 2026, "leagueId": "l26", "starters": [[1, 1, "p", 10]],
            "drafts": [{"picks": [{"pick": 1}]}], "titleGames": [{"week": 2}],
        }]}))
        (directory / "acquisitions.json").write_text(json.dumps({
            "rows": [{"season": 2026, "week": 1, "roster": 1, "player": "p"}],
            "audit": [{"season": 2026}],
        }))

    def test_validates_six_consistent_artifacts_and_rejects_duplicate_rows(self):
        league = {"season": "2026", "league_id": "l26", "total_rosters": 2}
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            self.write_snapshot(directory)
            harden.validate_snapshot(directory, 2026, league)
            duplicate = harden.read_csv(directory / "crosswalk.csv")
            duplicate.append(duplicate[0])
            harden.write_csv(directory / "crosswalk.csv", duplicate)
            with self.assertRaisesRegex(ValueError, "Duplicate .* crosswalk"):
                harden.validate_snapshot(directory, 2026, league)


class RefreshSafetyTests(unittest.TestCase):
    def test_already_archived_target_does_not_append_or_rewrite_rows(self):
        with tempfile.TemporaryDirectory() as temp:
            repo = Path(temp)
            sleeper = repo / "data" / "sleeper"
            sleeper.mkdir(parents=True)
            crosswalk = [
                {"season": "2025", "league_id": "100", "roster_id": "1", "owner_id": "101",
                 "inheriting_owner": ""},
                {"season": "2026", "league_id": "200", "roster_id": "1", "owner_id": "101",
                 "inheriting_owner": ""},
            ]
            harden.write_csv(sleeper / "crosswalk.csv", crosswalk)
            before = (sleeper / "crosswalk.csv").read_bytes()
            result = harden.refresh(repo, {"season": 2026, "super_bowl_date": "2027-02-14"},
                                    today=date(2027, 2, 21),
                                    fetcher=lambda _path: self.fail("must not rediscover an archived target"))
            self.assertEqual(result["changes"], "false")
            self.assertEqual((sleeper / "crosswalk.csv").read_bytes(), before)

    def test_pre_gate_and_export_failure_do_not_mutate_archive(self):
        with tempfile.TemporaryDirectory() as temp:
            repo = Path(temp)
            sleeper = repo / "data" / "sleeper"
            espn = repo / "data" / "espn"
            sleeper.mkdir(parents=True)
            espn.mkdir(parents=True)
            crosswalk = [{"season": "2025", "league_id": "100", "roster_id": "1", "owner_id": "101",
                          "inheriting_owner": ""}]
            harden.write_csv(sleeper / "crosswalk.csv", crosswalk)
            (espn / "acquisitions.json").write_text("{}")
            before = (sleeper / "crosswalk.csv").read_bytes()
            config = {"season": 2026, "super_bowl_date": "2027-02-14"}
            early = harden.refresh(repo, config, today=date(2027, 2, 20),
                                   fetcher=lambda _path: self.fail("pre-gate must not call API"))
            self.assertEqual(early["changes"], "false")
            self.assertEqual((sleeper / "crosswalk.csv").read_bytes(), before)

            league = {"league_id": "200", "season": "2026", "previous_league_id": "100",
                      "sport": "nfl", "season_type": "regular", "status": "complete", "total_rosters": 1}
            def fetch(_path):
                return [league]
            def fail_command(_command, _cwd):
                raise RuntimeError("simulated exporter failure")
            with self.assertRaisesRegex(RuntimeError, "simulated exporter"):
                harden.refresh(repo, config, today=date(2027, 2, 21), fetcher=fetch,
                               command_runner=fail_command)
            self.assertEqual((sleeper / "crosswalk.csv").read_bytes(), before)
            self.assertEqual(sorted(path.name for path in sleeper.iterdir()), ["crosswalk.csv"])


if __name__ == "__main__":
    unittest.main()
