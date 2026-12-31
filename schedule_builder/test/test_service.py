import hashlib
import json
import time
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from schedule_builder.service import (
    get_course_offerings,
    get_options,
    solve_schedule,
)
from schedule_builder.postprocessing import SortChain
from schedule_builder.scheduler import Group, Schedule, Section, SolverAll, TimeWeek


class ScheduleServiceTests(unittest.TestCase):
    def test_options_include_sample_data_and_postprocessing(self):
        options = get_options()

        self.assertIn("J26F.json", options["data_files"])
        self.assertTrue(options["postprocess"])
        self.assertTrue(options["effect_catalog"]["metrics"])
        self.assertTrue(options["effect_catalog"]["templates"])

    def test_engine_section_filter_applies_before_result_limit(self):
        result = solve_schedule(
            {"CSC101H": ["M0910", "T0910", "W0910"]},
            max_schedules=1,
            engine_effects=[
                {
                    "action": "filter",
                    "metric": "section_assignment",
                    "operator": "in",
                    "course": "CSC101H",
                    "sections": ["T0910"],
                }
            ],
        )

        self.assertEqual(result["schedule_count"], 1)
        self.assertFalse(result["truncated"])
        self.assertEqual(
            result["groups"][0]["variants"][0]["assignment"][0]["section"],
            "T0910",
        )

    def test_engine_filter_reports_more_accepted_results_than_cap(self):
        result = solve_schedule(
            {"CSC101H": ["M0910", "T0910", "W0910"]},
            max_schedules=1,
            engine_effects=[
                {
                    "action": "filter",
                    "metric": "section_assignment",
                    "operator": "in",
                    "course": "CSC101H",
                    "sections": ["M0910", "T0910"],
                }
            ],
        )

        self.assertEqual(result["schedule_count"], 1)
        self.assertTrue(result["truncated"])

    def test_solver_caps_candidates_rejected_by_engine_filter(self):
        solver = SolverAll(
            TimeWeek(60),
            [],
            [
                Group(
                    "CSC101H",
                    [Section("M0910", []), Section("T0910", [])],
                )
            ],
        )

        schedules = solver.solve(
            max_results=10,
            schedule_filter=lambda _schedule: False,
            max_examined=1,
        )

        self.assertEqual(schedules, [])
        self.assertEqual(solver.examined, 1)
        self.assertTrue(solver.truncated)

    def test_sort_chain_supports_custom_filter_and_ranking_steps(self):
        timeframe = TimeWeek(60)
        schedules = [
            Schedule(timeframe, {"CSC101H": Section("later", [])}),
            Schedule(timeframe, {"CSC101H": Section("preferred", [])}),
            Schedule(timeframe, {"CSC101H": Section("excluded", [])}),
        ]
        chain = SortChain(schedules)
        chain.add_filter(
            lambda schedule: schedule.assignment["CSC101H"].name != "excluded",
            "exclude one choice",
        )
        chain.add_rank(
            lambda schedule: (
                0 if schedule.assignment["CSC101H"].name == "preferred" else 1
            ),
            "prefer selected choice",
        )

        results = chain.evaluate()

        self.assertEqual(
            [
                schedule.assignment["CSC101H"].name
                for schedule, _scores in results
            ],
            ["preferred", "later"],
        )

    def test_engine_lunch_filter_and_rank_rules(self):
        filtered = solve_schedule(
            {"CSC101H": ["M0910", "M1215"]},
            engine_effects=[
                {
                    "action": "filter",
                    "metric": "lunch_break_days",
                    "operator": "gte",
                    "value": 5,
                    "window_start": 12,
                    "window_end": 15,
                    "break_minutes": 60,
                }
            ],
        )
        self.assertEqual(filtered["schedule_count"], 1)
        self.assertEqual(
            filtered["groups"][0]["variants"][0]["assignment"][0]["section"],
            "M0910",
        )

        ranked = solve_schedule(
            {"CSC101H": ["T0910", "M0910"], "MAT101H": ["M1011"]},
            engine_effects=[
                {
                    "action": "rank",
                    "metric": "class_days",
                    "direction": "asc",
                }
            ],
        )
        ranked_assignment = {
            entry["course"]: entry["section"]
            for entry in ranked["groups"][0]["variants"][0]["assignment"]
        }
        self.assertEqual(ranked_assignment, {"MAT101H": "M1011", "CSC101H": "M0910"})
        self.assertEqual(
            ranked["groups"][0]["variants"][0]["scores"],
            [1.0],
        )
        self.assertEqual(
            ranked["ranking_rules"],
            [{"action": "rank", "metric": "class_days", "direction": "asc"}],
        )

    def test_groups_are_ordered_by_their_best_ranked_variant(self):
        result = solve_schedule(
            {
                "CSC101H": ["M0910", "T0910"],
                "CSC101T": ["M1011", "W1011"],
            },
            group_by=["CSC101T"],
            engine_effects=[
                {
                    "action": "rank",
                    "metric": "class_days",
                    "direction": "asc",
                }
            ],
        )

        self.assertEqual(
            result["groups"][0]["common_assignment"],
            [{"course": "CSC101H", "section": "M0910"}],
        )
        self.assertEqual(
            [group["variants"][0]["scores"][0] for group in result["groups"]],
            [1.0, 2.0],
        )

    def test_templates_recreate_legacy_meal_and_break_chunk_metrics(self):
        meal_filtered = solve_schedule(
            {"CSC101H": ["M0910", "M1215"]},
            engine_effects=[
                {
                    "action": "filter",
                    "metric": "meal_break_windows",
                    "operator": "gte",
                    "value": 10,
                    "break_minutes": 60,
                }
            ],
        )
        self.assertEqual(meal_filtered["schedule_count"], 1)
        self.assertEqual(
            meal_filtered["groups"][0]["variants"][0]["assignment"][0]["section"],
            "M0910",
        )

        chunks_ranked = solve_schedule(
            {"CSC101H": ["M0910M1112"]},
            engine_effects=[
                {
                    "action": "rank",
                    "metric": "break_chunks",
                    "direction": "asc",
                    "window_start": 9,
                    "window_end": 22,
                }
            ],
        )
        self.assertEqual(
            chunks_ranked["groups"][0]["variants"][0]["scores"],
            [2.0],
        )

    def test_invalid_engine_effect_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "valid section choices"):
            solve_schedule(
                {"CSC101H": ["M0910"]},
                engine_effects=[
                    {
                        "action": "filter",
                        "metric": "section_assignment",
                        "operator": "in",
                        "course": "CSC101H",
                        "sections": ["T0910"],
                    }
                ],
            )

    def test_conflicting_sections_are_not_returned(self):
        result = solve_schedule(
            {
                "CSC101H": ["M0910", "T0910"],
                "MAT101H": ["M0910"],
            }
        )

        self.assertEqual(result["count"], 1)
        self.assertEqual(result["slot_minutes"], 60)
        schedule = result["groups"][0]["variants"][0]
        self.assertEqual(
            {entry["course"]: entry["section"] for entry in schedule["assignment"]},
            {"CSC101H": "T0910", "MAT101H": "M0910"},
        )
        self.assertIn(
            {"slot": 9, "day": 0},
            result["section_cells"]["MAT101H"]["M0910"],
        )
        self.assertIn(
            {"slot": 9, "day": 1},
            result["section_cells"]["CSC101H"]["T0910"],
        )

    def test_invalid_section_time_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "Invalid section time"):
            solve_schedule({"CSC101H": ["M2510"]})

    def test_section_codes_and_ten_minute_conflicts_are_supported(self):
        result = solve_schedule(
            {
                "CSC101H1:LEC": [
                    {
                        "code": "LEC0101",
                        "meetings": [{"day": 0, "start": 550, "end": 570}],
                    }
                ],
                "MAT101H1:TUT": [
                    {
                        "code": "TUT0101",
                        "meetings": [{"day": 0, "start": 560, "end": 580}],
                    }
                ],
            }
        )

        self.assertEqual(result["slot_minutes"], 10)
        self.assertEqual(result["schedule_count"], 0)

        non_overlapping = solve_schedule(
            {
                "CSC101H1:LEC": [
                    {
                        "code": "LEC0101",
                        "meetings": [{"day": 0, "start": 540, "end": 550}],
                    }
                ],
                "MAT101H1:TUT": [
                    {
                        "code": "TUT0101",
                        "meetings": [{"day": 0, "start": 550, "end": 560}],
                    }
                ],
            }
        )
        self.assertEqual(non_overlapping["slot_minutes"], 10)
        self.assertEqual(non_overlapping["schedule_count"], 1)
        self.assertEqual(
            {
                entry["course"]: entry["section"]
                for entry in non_overlapping["groups"][0]["variants"][0][
                    "assignment"
                ]
            },
            {
                "CSC101H1:LEC": "LEC0101",
                "MAT101H1:TUT": "TUT0101",
            },
        )

    def test_invalid_structured_meeting_time_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "Invalid meeting time"):
            solve_schedule(
                {
                    "CSC101H1:LEC": [
                        {
                            "code": "LEC0101",
                            "meetings": [{"day": 0, "start": 541, "end": 600}],
                        }
                    ]
                }
            )

    def test_schedule_limit_reports_truncation(self):
        result = solve_schedule(
            {"CSC101H": ["M0910", "T0910"], "MAT101H": ["W1011", "H1011"]},
            max_schedules=2,
        )

        self.assertEqual(result["schedule_count"], 2)
        self.assertTrue(result["truncated"])

    def test_selected_postprocessing_returns_scores(self):
        result = solve_schedule(
            {"CSC101H": ["M0910", "T0910"]},
            ["maximize_lunch_breaks_passing"],
        )

        self.assertEqual(result["count"], 2)
        self.assertTrue(
            all(
                variant["scores"]
                for group in result["groups"]
                for variant in group["variants"]
            )
        )

    def test_groupable_course_variations_share_a_group(self):
        query = {"CSC101H": ["M0910"], "CSC101T": ["T1011", "T1112"]}

        result = solve_schedule(query, group_by=["CSC101T"])

        self.assertEqual(result["count"], 1)
        self.assertEqual(result["schedule_count"], 2)
        group = result["groups"][0]
        self.assertEqual(group["common_assignment"], [{"course": "CSC101H", "section": "M0910"}])
        self.assertEqual(len(group["variants"]), 2)

    def test_limit_counts_groups_and_keeps_all_group_variants(self):
        query = {"CSC101H": ["M0910", "W0910"], "CSC101T": ["T1011", "T1112"]}

        result = solve_schedule(query, limit=1, group_by=["CSC101T"])

        self.assertEqual(result["count"], 2)
        self.assertEqual(result["schedule_count"], 4)
        self.assertEqual(len(result["groups"]), 1)
        self.assertEqual(len(result["groups"][0]["variants"]), 2)

    def test_unknown_postprocessing_option_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "known options"):
            solve_schedule({"CSC101H": ["M0910"]}, ["not-a-real-option"])

    @patch("schedule_builder.service.fetch_course_by_code")
    def test_linked_ttb_sections_only_offer_valid_pairs(self, fetch_course):
        fetch_course.return_value = {
            "status": [{"code": 0, "message": "Success"}],
            "payload": {
                "pageableCourse": {
                    "courses": [
                        {
                            "code": "ZZZ999H1",
                            "name": "Test Course",
                            "sessions": ["20269"],
                            "sections": [
                                {
                                    "name": "LEC0101",
                                    "teachMethod": "LEC",
                                    "sectionNumber": "0101",
                                    "meetingTimes": [
                                        {
                                            "sessionCode": "20269",
                                            "start": {
                                                "day": 1,
                                                "millisofday": 32_400_000,
                                            },
                                            "end": {
                                                "day": 1,
                                                "millisofday": 36_000_000,
                                            },
                                        }
                                    ],
                                },
                                {
                                    "name": "LEC0201",
                                    "teachMethod": "LEC",
                                    "sectionNumber": "0201",
                                    "meetingTimes": [
                                        {
                                            "sessionCode": "20269",
                                            "start": {
                                                "day": 2,
                                                "millisofday": 32_400_000,
                                            },
                                            "end": {
                                                "day": 2,
                                                "millisofday": 36_000_000,
                                            },
                                        }
                                    ],
                                },
                                {
                                    "name": "TUT0301",
                                    "teachMethod": "TUT",
                                    "sectionNumber": "0301",
                                    "linkedMeetingSections": [
                                        {
                                            "teachMethod": "LEC",
                                            "sectionNumber": "0201",
                                            "type": None,
                                        }
                                    ],
                                    "meetingTimes": [
                                        {
                                            "sessionCode": "20269",
                                            "start": {
                                                "day": 3,
                                                "millisofday": 36_000_000,
                                            },
                                            "end": {
                                                "day": 3,
                                                "millisofday": 39_600_000,
                                            },
                                        }
                                    ],
                                },
                                {
                                    "name": "TUT0401",
                                    "teachMethod": "TUT",
                                    "sectionNumber": "0401",
                                    "meetingTimes": [
                                        {
                                            "sessionCode": "20269",
                                            "start": {
                                                "day": 4,
                                                "millisofday": 36_000_000,
                                            },
                                            "end": {
                                                "day": 4,
                                                "millisofday": 39_600_000,
                                            },
                                        }
                                    ],
                                }
                            ],
                        }
                    ]
                }
            }
        }

        with TemporaryDirectory() as cache_directory:
            with patch(
                "schedule_builder.service.TTB_CACHE_DIR", Path(cache_directory)
            ):
                with patch(
                    "schedule_builder.service.get_timetable_sessions",
                    return_value=[
                        {"label": "Fall 2026", "value": "20269"},
                        {"label": "Winter 2027", "value": "20271"},
                    ],
                ):
                    offerings = get_course_offerings(
                        "ZZZ999H1",
                        "20269",
                        "Test Course",
                        "Course description",
                    )

                component = offerings["components"][0]
                self.assertEqual(component["teach_method"], "LEC+TUT")
                result = solve_schedule({component["key"]: component["sections"]})
                assigned_sections = {
                    variant["assignment"][0]["section"]
                    for group in result["groups"]
                    for variant in group["variants"]
                }
                self.assertEqual(
                    assigned_sections,
                    {"LEC0201 + TUT0301", "LEC0101 + TUT0401"},
                )

    @patch("schedule_builder.service.fetch_course_by_code")
    def test_saved_course_cache_is_shared_between_sessions(self, fetch_course):
        fetch_course.return_value = {
            "status": [{"code": 0, "message": "Success"}],
            "payload": {
                "pageableCourse": {
                    "courses": [
                        {
                            "code": "ZZZ998H1",
                            "name": "Cached Course",
                            "sessions": ["20269", "20271", "20269-20271"],
                            "sections": [
                                {
                                    "name": "LEC0101",
                                    "teachMethod": "LEC",
                                    "meetingTimes": [
                                        {
                                            "sessionCode": "20269",
                                            "start": {
                                                "day": 1,
                                                "millisofday": 32_400_000,
                                            },
                                            "end": {
                                                "day": 1,
                                                "millisofday": 36_000_000,
                                            },
                                        },
                                        {
                                            "sessionCode": "20271",
                                            "start": {
                                                "day": 2,
                                                "millisofday": 36_000_000,
                                            },
                                            "end": {
                                                "day": 2,
                                                "millisofday": 39_600_000,
                                            },
                                        },
                                    ],
                                    "deliveryModes": [
                                        {"session": "20269", "mode": "INPER"},
                                        {"session": "20271", "mode": "INPER"},
                                    ],
                                    "instructors": [],
                                }
                            ],
                        }
                    ]
                }
            },
        }

        with TemporaryDirectory() as cache_directory:
            with patch(
                "schedule_builder.service.TTB_CACHE_DIR", Path(cache_directory)
            ):
                with patch(
                    "schedule_builder.service.get_timetable_sessions",
                    return_value=[
                        {"label": "Fall 2026", "value": "20269"},
                        {"label": "Winter 2027", "value": "20271"},
                    ],
                ):
                    fall = get_course_offerings(
                        "ZZZ998H1", "20269", "Cached Course", "Description"
                    )
                    winter = get_course_offerings(
                        "ZZZ998H1", "20271", "Cached Course", "Description"
                    )

                self.assertEqual(fall["session"], "20269")
                self.assertEqual(winter["session"], "20271")
                self.assertEqual(fetch_course.call_count, 1)
                cache_files = list(Path(cache_directory).glob("*.json"))
                self.assertEqual(len(cache_files), 1)
                self.assertNotIn("pageableCourse", cache_files[0].read_text())

    @patch("schedule_builder.service.fetch_course_by_code")
    def test_same_course_records_are_saved_for_each_session(self, fetch_course):
        def course_record(session, section_code):
            return {
                "code": "ZZZ997H1",
                "name": "Multi-session Course",
                "sessions": [session],
                "sections": [
                    {
                        "name": section_code,
                        "teachMethod": "LEC",
                        "deliveryModes": [{"session": session, "mode": "ASYNC"}],
                    }
                ],
            }

        fetch_course.return_value = {
            "status": [{"code": 0, "message": "Success"}],
            "payload": {
                "pageableCourse": {
                    "total": 2,
                    "courses": [
                        course_record("20269", "LEC0101"),
                        course_record("20271", "LEC0201"),
                    ],
                }
            },
        }

        with TemporaryDirectory() as cache_directory:
            with patch(
                "schedule_builder.service.TTB_CACHE_DIR", Path(cache_directory)
            ):
                with patch(
                    "schedule_builder.service.get_timetable_sessions",
                    return_value=[
                        {"label": "Fall 2026", "value": "20269"},
                        {"label": "Winter 2027", "value": "20271"},
                    ],
                ):
                    fall = get_course_offerings(
                        "ZZZ997H1", "20269", "Multi-session Course", "Description"
                    )
                    winter = get_course_offerings(
                        "ZZZ997H1", "20271", "Multi-session Course", "Description"
                    )

        self.assertEqual(
            [section["code"] for section in fall["components"][0]["sections"]],
            ["LEC0101"],
        )
        self.assertEqual(
            [section["code"] for section in winter["components"][0]["sections"]],
            ["LEC0201"],
        )
        fetch_course.assert_called_once_with(
            "ZZZ997H1", ["20269", "20271"]
        )

    @patch("schedule_builder.service.fetch_course_by_code")
    def test_legacy_course_cache_prevents_false_not_found(self, fetch_course):
        now = time.time()
        cached_offering = {
            "code": "MAT237Y1",
            "title": "Multivariable Calculus with Proofs",
            "sessions": ["20269", "20271"],
            "session": "20269",
            "components": [],
            "tba_sections": 0,
        }
        legacy_snapshot = {
            "cached_at": now,
            "offerings": {
                "20269": cached_offering,
                "20271": {**cached_offering, "session": "20271"},
            },
        }
        negative_snapshot = {
            "cached_at": now,
            "not_found": True,
            "offerings": {},
        }

        with TemporaryDirectory() as cache_directory:
            cache_path = Path(cache_directory)
            legacy_name = hashlib.sha256(b"MAT237Y1|Y").hexdigest() + ".json"
            current_name = hashlib.sha256(b"MAT237Y1").hexdigest() + ".json"
            (cache_path / legacy_name).write_text(
                json.dumps(legacy_snapshot), encoding="utf-8"
            )
            (cache_path / current_name).write_text(
                json.dumps(negative_snapshot), encoding="utf-8"
            )

            with patch(
                "schedule_builder.service.TTB_CACHE_DIR", cache_path
            ):
                offering = get_course_offerings(
                    "MAT237Y1",
                    "20269",
                    "Multivariable Calculus with Proofs",
                    "Description",
                )

            migrated = json.loads((cache_path / current_name).read_text())

        self.assertEqual(offering["session"], "20269")
        self.assertEqual(offering["code"], "MAT237Y1")
        self.assertIn("20269", migrated["offerings"])
        self.assertNotIn("not_found", migrated)
        fetch_course.assert_not_called()


if __name__ == "__main__":
    unittest.main()
