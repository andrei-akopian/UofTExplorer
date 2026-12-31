"""TTB request and response helpers used by the Scheduler."""

from typing import Any

import requests

GET_PAGEABLE_COURSES = "https://api.easi.utoronto.ca/ttb/getPageableCourses"
GET_REFERENCE_DATA = "https://api.easi.utoronto.ca/ttb/reference-data"
TTB_HEADERS = {
    "Accept": "application/json, text/plain, */*",
    "Origin": "https://ttb.utoronto.ca",
    "Referer": "https://ttb.utoronto.ca/",
}
TTB_DAYS = {1: 0, 2: 1, 3: 2, 4: 3, 5: 4}
TEACH_METHOD_LABELS = {
    "LEC": "Lecture",
    "TUT": "Tutorial",
    "PRA": "Practical",
    "LAB": "Laboratory",
    "SEM": "Seminar",
}


def fetch_course_by_code(
    course_code: str, sessions: list[str]
) -> dict[str, Any]:
    """Fetch exact-code TTB offerings for the currently selectable sessions."""
    request_data = {
        "courseCodeAndTitleProps": {
            "courseCode": course_code,
            "courseSectionCode": "",
            "courseTitle": "",
            "searchCourseDescription": False,
        },
        "departmentProps": [],
        "campuses": [],
        "sessions": sessions,
        "requirementProps": [],
        "instructor": "",
        "courseLevels": [],
        "deliveryModes": [],
        "dayPreferences": [],
        "timePreferences": [],
        "divisions": [],
        "creditWeights": [],
        "availableSpace": False,
        "waitListable": False,
        "page": 1,
        "pageSize": 50,
        "direction": "asc",
    }
    response = requests.post(
        GET_PAGEABLE_COURSES,
        json=request_data,
        headers=TTB_HEADERS,
        timeout=(2, 8),
    )
    if response.status_code == 404:
        return response.json()
    response.raise_for_status()
    return response.json()


def fetch_reference_data() -> dict[str, Any]:
    """Fetch TTB reference data, including available academic sessions."""
    response = requests.get(
        GET_REFERENCE_DATA,
        headers=TTB_HEADERS,
        timeout=(2, 8),
    )
    response.raise_for_status()
    return response.json()


def parse_course_offerings(
    course: dict[str, Any], session: str
) -> dict[str, Any]:
    """Normalize one TTB course into compact, session-specific section choices."""
    sessions = course.get("sessions", [])
    sections = course.get("sections", [])
    if not isinstance(sessions, list) or not isinstance(sections, list):
        raise ValueError("TTB returned invalid course sections.")
    if session not in sessions:
        raise ValueError(f"{course.get('code', 'Course')} is not offered in {session}.")

    parsed_sections = []
    tba_sections = 0
    for section in sections:
        if not isinstance(section, dict):
            raise ValueError("TTB returned an invalid section.")
        if section.get("cancelInd") == "Y":
            continue

        teach_method = section.get("teachMethod")
        section_code = section.get("name")
        if not isinstance(teach_method, str) or not teach_method:
            raise ValueError("TTB returned a section without a teaching method.")
        if not isinstance(section_code, str) or not section_code:
            raise ValueError("TTB returned a section without a section code.")

        section_number = section.get("sectionNumber")
        if section_number is not None and not isinstance(section_number, str):
            raise ValueError("TTB returned an invalid section number.")
        linked_sections = section.get("linkedMeetingSections", [])
        if linked_sections is None:
            linked_sections = []
        if not isinstance(linked_sections, list):
            raise ValueError("TTB returned invalid linked section data.")
        links = []
        for linked_section in linked_sections:
            if not isinstance(linked_section, dict):
                raise ValueError("TTB returned invalid linked section data.")
            linked_method = linked_section.get("teachMethod")
            linked_number = linked_section.get("sectionNumber")
            if (
                not isinstance(linked_method, str)
                or not linked_method
                or not isinstance(linked_number, str)
                or not linked_number
            ):
                raise ValueError("TTB returned invalid linked section data.")
            links.append((linked_method, linked_number))

        meetings = []
        section_meetings = section.get("meetingTimes", [])
        if not isinstance(section_meetings, list):
            raise ValueError("TTB returned invalid section meeting times.")
        for meeting in section_meetings:
            if not isinstance(meeting, dict):
                raise ValueError("TTB returned an invalid section meeting time.")
            if meeting.get("sessionCode") != session:
                continue
            start = meeting.get("start", {})
            end = meeting.get("end", {})
            if not isinstance(start, dict) or not isinstance(end, dict):
                raise ValueError("TTB returned an invalid section meeting time.")
            day = TTB_DAYS.get(start.get("day"))
            start_millis = start.get("millisofday")
            end_millis = end.get("millisofday")
            if (
                day is None
                or not isinstance(start_millis, int)
                or not isinstance(end_millis, int)
            ):
                raise ValueError("TTB returned an invalid section meeting time.")

            start_minutes = start_millis // 60_000
            end_minutes = end_millis // 60_000
            if (
                start_millis % 60_000
                or end_millis % 60_000
                or start_minutes >= end_minutes
                or end_minutes > 24 * 60
            ):
                raise ValueError("TTB returned an invalid section meeting time.")
            meetings.append(
                {"day": day, "start": start_minutes, "end": end_minutes}
            )

        section_delivery_modes = section.get("deliveryModes", [])
        if not isinstance(section_delivery_modes, list) or not all(
            isinstance(item, dict) for item in section_delivery_modes
        ):
            raise ValueError("TTB returned invalid section delivery modes.")
        session_delivery_modes = [
            item.get("mode")
            for item in section_delivery_modes
            if item.get("session") == session
        ]
        if not meetings and not session_delivery_modes:
            continue
        is_asynchronous = any(
            mode in {"ASYNC", "ASYIF"} for mode in session_delivery_modes
        )
        schedulable = bool(meetings) or is_asynchronous
        if not schedulable:
            tba_sections += 1
        instructors = section.get("instructors", [])
        if not isinstance(instructors, list) or not all(
            isinstance(instructor, dict) for instructor in instructors
        ):
            raise ValueError("TTB returned invalid section instructors.")
        parsed_sections.append(
            {
                "teach_method": teach_method,
                "number": section_number,
                "code": section_code,
                "meetings": meetings,
                "instructors": [
                    " ".join(
                        part
                        for part in (
                            instructor.get("firstName", ""),
                            instructor.get("lastName", ""),
                        )
                        if part
                    )
                    for instructor in instructors
                ],
                "links": links,
                "schedulable": schedulable,
            }
        )

    sections_by_number = {}
    for section in parsed_sections:
        number = section["number"]
        if number is None:
            continue
        identity = (section["teach_method"], number)
        if identity in sections_by_number:
            raise ValueError("TTB returned duplicate section numbers.")
        sections_by_number[identity] = section

    linked_section_codes = set()
    linked_pairs = {}
    has_section_links = False
    for section in parsed_sections:
        for linked_method, linked_number in section["links"]:
            has_section_links = True
            linked = sections_by_number.get((linked_method, linked_number))
            if linked is None:
                raise ValueError("TTB returned a link to a missing section.")
            if {section["teach_method"], linked["teach_method"]} != {"LEC", "TUT"}:
                raise ValueError("TTB returned an unsupported linked section pair.")

            lecture = section if section["teach_method"] == "LEC" else linked
            tutorial = section if section["teach_method"] == "TUT" else linked
            linked_section_codes.update((lecture["code"], tutorial["code"]))
            if lecture["schedulable"] and tutorial["schedulable"]:
                linked_pairs[(lecture["code"], tutorial["code"])] = (
                    lecture,
                    tutorial,
                )

    components: dict[str, dict[str, Any]] = {}
    course_code = course["code"]
    if has_section_links:
        linked_choices = [
            {
                "code": f"{lecture['code']} + {tutorial['code']}",
                "meetings": lecture["meetings"] + tutorial["meetings"],
                "instructors": list(
                    dict.fromkeys(
                        lecture["instructors"] + tutorial["instructors"]
                    )
                ),
            }
            for lecture, tutorial in linked_pairs.values()
        ]
        unlinked_lectures = [
            section
            for section in parsed_sections
            if section["teach_method"] == "LEC"
            and section["code"] not in linked_section_codes
            and section["schedulable"]
        ]
        unlinked_tutorials = [
            section
            for section in parsed_sections
            if section["teach_method"] == "TUT"
            and section["code"] not in linked_section_codes
            and section["schedulable"]
        ]
        linked_choices.extend(
            {
                "code": f"{lecture['code']} + {tutorial['code']}",
                "meetings": lecture["meetings"] + tutorial["meetings"],
                "instructors": list(
                    dict.fromkeys(
                        lecture["instructors"] + tutorial["instructors"]
                    )
                ),
            }
            for lecture in unlinked_lectures
            for tutorial in unlinked_tutorials
        )
        key = f"{course_code}:LEC+TUT"
        components[key] = {
            "key": key,
            "teach_method": "LEC+TUT",
            "label": "Lecture + Tutorial",
            "sections": linked_choices,
        }

    for section in parsed_sections:
        if not section["schedulable"] or section["teach_method"] not in {
            "LEC",
            "TUT",
            "PRA",
            "LAB",
            "SEM",
        }:
            continue
        if has_section_links and section["teach_method"] in {"LEC", "TUT"}:
            continue
        component_key = f"{course_code}:{section['teach_method']}"
        component = components.setdefault(
            component_key,
            {
                "key": component_key,
                "teach_method": section["teach_method"],
                "label": TEACH_METHOD_LABELS.get(
                    section["teach_method"], section["teach_method"].title()
                ),
                "sections": [],
            },
        )
        component["sections"].append(
            {
                "code": section["code"],
                "meetings": section["meetings"],
                "instructors": section["instructors"],
            }
        )

    return {
        "code": course_code,
        "title": course.get("name", ""),
        "sessions": sessions,
        "session": session,
        "components": list(components.values()),
        "tba_sections": tba_sections,
    }


def parse_sessions(reference_data: dict[str, Any]) -> list[dict[str, str]]:
    """Extract selectable single-term sessions from TTB reference data."""
    payload = reference_data.get("payload", {})
    if not isinstance(payload, dict):
        raise ValueError("TTB returned invalid timetable sessions.")
    sessions = payload.get("currentSessions", payload.get("sessions", []))
    if not isinstance(sessions, list):
        raise ValueError("TTB returned invalid timetable sessions.")
    return [
        {"label": session["label"], "value": session["value"]}
        for session in sessions
        if isinstance(session, dict)
        and not session.get("header")
        and isinstance(session.get("label"), str)
        and isinstance(session.get("value"), str)
        and "-" not in session["value"]
    ]
