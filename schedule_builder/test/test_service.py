import unittest

from schedule_builder.service import get_options, solve_schedule


class ScheduleServiceTests(unittest.TestCase):
    def test_options_include_sample_data_and_postprocessing(self):
        options = get_options()

        self.assertIn("J26F.json", options["data_files"])
        self.assertTrue(options["postprocess"])

    def test_conflicting_sections_are_not_returned(self):
        result = solve_schedule(
            {
                "CSC101H": ["M0910", "T0910"],
                "MAT101H": ["M0910"],
            }
        )

        self.assertEqual(result["count"], 1)
        schedule = result["groups"][0]["variants"][0]
        self.assertEqual(
            {entry["course"]: entry["section"] for entry in schedule["assignment"]},
            {"CSC101H": "T0910", "MAT101H": "M0910"},
        )
        self.assertEqual(schedule["rows"][2]["cells"][0], ["MAT101H"])
        self.assertEqual(schedule["rows"][2]["cells"][1], ["CSC101H"])

    def test_invalid_section_time_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "Invalid section time"):
            solve_schedule({"CSC101H": ["M2510"]})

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


if __name__ == "__main__":
    unittest.main()
