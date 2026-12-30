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
        schedule = result["schedules"][0]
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
        self.assertTrue(all(schedule["scores"] for schedule in result["schedules"]))

    def test_unknown_postprocessing_option_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "known options"):
            solve_schedule({"CSC101H": ["M0910"]}, ["not-a-real-option"])


if __name__ == "__main__":
    unittest.main()
