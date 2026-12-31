import unittest
from unittest.mock import Mock, patch

from scraper.courses.ttb_parser import parse_course_offerings, parse_sessions
from schedule_builder.ttb import GET_PAGEABLE_COURSES, fetch_course_by_code


class TTBParserTests(unittest.TestCase):
    @patch("schedule_builder.ttb.requests.post")
    def test_course_lookup_uses_exact_code_and_selected_sessions(self, post):
        response = Mock()
        response.status_code = 200
        response.json.return_value = {"payload": {}}
        post.return_value = response

        fetch_course_by_code("CSC209H1", ["20269", "20271"])

        post.assert_called_once()
        self.assertEqual(post.call_args.args[0], GET_PAGEABLE_COURSES)
        request_data = post.call_args.kwargs["json"]
        self.assertEqual(
            request_data["courseCodeAndTitleProps"]["courseCode"], "CSC209H1"
        )
        self.assertEqual(request_data["sessions"], ["20269", "20271"])

    def test_parse_course_offerings_filters_session_and_groups_components(self):
        course = {
            "code": "MAT237Y1",
            "name": "Multivariable Calculus with Proofs",
            "sessions": ["20269", "20271"],
            "sections": [
                {
                    "name": "LEC0101",
                    "teachMethod": "LEC",
                    "linkedMeetingSections": None,
                    "meetingTimes": [
                        {
                            "sessionCode": "20269",
                            "start": {"day": 1, "millisofday": 32_400_000},
                            "end": {"day": 1, "millisofday": 36_000_000},
                        },
                        {
                            "sessionCode": "20271",
                            "start": {"day": 1, "millisofday": 32_400_000},
                            "end": {"day": 1, "millisofday": 36_000_000},
                        },
                    ],
                    "deliveryModes": [{"session": "20269", "mode": "INPER"}],
                    "instructors": [{"firstName": "Ada", "lastName": "Lovelace"}],
                },
                {
                    "name": "TUT0101",
                    "teachMethod": "TUT",
                    "meetingTimes": [
                        {
                            "sessionCode": "20269",
                            "start": {"day": 2, "millisofday": 36_000_000},
                            "end": {"day": 2, "millisofday": 39_600_000},
                        }
                    ],
                    "deliveryModes": [{"session": "20269", "mode": "INPER"}],
                    "instructors": [],
                },
                {
                    "name": "TUT0201",
                    "teachMethod": "TUT",
                    "tbaInd": "Y",
                    "meetingTimes": [],
                    "deliveryModes": [{"session": "20269", "mode": "INPER"}],
                    "instructors": [],
                },
                {
                    "name": "TUT0301",
                    "teachMethod": "TUT",
                    "tbaInd": "Y",
                    "meetingTimes": [],
                    "deliveryModes": [{"session": "20271", "mode": "INPER"}],
                    "instructors": [],
                },
                {
                    "name": "LEC0201",
                    "teachMethod": "LEC",
                    "tbaInd": "Y",
                    "meetingTimes": [],
                    "deliveryModes": [{"session": "20269", "mode": "ASYNC"}],
                    "instructors": [],
                },
            ],
        }

        result = parse_course_offerings(course, "20269")

        self.assertEqual(result["title"], "Multivariable Calculus with Proofs")
        components = {component["teach_method"]: component for component in result["components"]}
        self.assertEqual(
            components["LEC"]["sections"][0]["meetings"],
            [{"day": 0, "start": 540, "end": 600}],
        )
        self.assertEqual(
            components["LEC"]["sections"][0]["instructors"], ["Ada Lovelace"]
        )
        self.assertEqual(
            components["LEC"]["sections"][1],
            {"code": "LEC0201", "meetings": [], "instructors": []},
        )
        self.assertEqual(
            [section["code"] for section in components["TUT"]["sections"]],
            ["TUT0101"],
        )
        self.assertEqual(result["tba_sections"], 1)

    def test_parse_sessions_omits_group_headers(self):
        result = parse_sessions(
            {
                "payload": {
                    "currentSessions": [
                        {"label": "Fall-Winter", "value": "Fall-Winter", "header": True},
                        {"label": "Fall 2026", "value": "20269", "header": False},
                        {
                            "label": "Fall 2026 - Winter 2027",
                            "value": "20269-20271",
                            "header": False,
                        },
                    ]
                }
            }
        )

        self.assertEqual(result, [{"label": "Fall 2026", "value": "20269"}])

    def test_parse_course_offerings_rejects_malformed_meeting_lists(self):
        course = {
            "code": "CSC108H1",
            "sessions": ["20269"],
            "sections": [
                {
                    "name": "LEC0101",
                    "teachMethod": "LEC",
                    "meetingTimes": None,
                }
            ],
        }

        with self.assertRaisesRegex(ValueError, "meeting times"):
            parse_course_offerings(course, "20269")


if __name__ == "__main__":
    unittest.main()
