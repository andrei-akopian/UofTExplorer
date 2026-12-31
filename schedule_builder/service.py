"""Schedule generation helpers for the UofTExplorer API."""

import hashlib
import json
import logging
import os
import re
import tempfile
import threading
import time
from collections import OrderedDict
from copy import deepcopy
from functools import lru_cache
from pathlib import Path
from typing import Any

import requests

from . import pp_template
from .effects import (
    effect_value_from_facts,
    effect_score_from_facts,
    filter_schedule,
    get_effect_catalog,
    ScheduleFacts,
    validate_effect_rules,
)
from .postprocessing import SortChain
from .scheduler import Group, Schedule, Section, SolverAll, TimeWeek
from .ttb import (
    fetch_course_by_code,
    fetch_reference_data,
    parse_course_offerings,
    parse_sessions,
)

DATA_DIR = Path(__file__).resolve().parent / "data"
TTB_CACHE_DIR = Path(
    os.environ.get(
        "SCHEDULER_TTB_CACHE_DIR",
        str(
            Path(__file__).resolve().parents[1]
            / "scraper"
            / "data"
            / "ttb_schedule_cache"
        ),
    )
).expanduser()
DAY_CODES = {"M": "0", "T": "1", "W": "2", "H": "3", "F": "4"}
SECTION_PART = re.compile(r"([MTWHF]+)(\d{4})")
MAX_RESULT_LIMIT = 100
MAX_SCHEDULES = 10_000
MAX_FILTERED_CANDIDATES = 100_000
TTB_CACHE_TTL_SECONDS = 30 * 60
TTB_CACHE_MAX_SIZE = 256
TTB_DISK_CACHE_TTL_SECONDS = 7 * 24 * 60 * 60
TTB_NOT_FOUND_CACHE_TTL_SECONDS = 24 * 60 * 60
logger = logging.getLogger(__name__)
_TTB_CACHE: OrderedDict[
    tuple[str, str], tuple[float, dict[str, Any]]
] = OrderedDict()
_TTB_CACHE_LOCK = threading.Lock()
_TTB_DISK_CACHE_LOCK = threading.Lock()


class TTBRequestError(Exception):
    """A failure fetching current timetable data from TTB."""


class TTBNotFoundError(TTBRequestError):
    """No course offerings were found for a TTB course/session."""


class TTBTimeoutError(TTBRequestError):
    """The TTB service did not answer within the request timeout."""


@lru_cache(maxsize=1)
def get_timetable_sessions() -> list[dict[str, str]]:
    """Return the available TTB sessions."""
    try:
        return parse_sessions(fetch_reference_data())
    except requests.Timeout as error:
        raise TTBTimeoutError("TTB session lookup timed out.") from error
    except requests.RequestException as error:
        raise TTBRequestError("Could not load timetable sessions from TTB.") from error
    except ValueError as error:
        raise TTBRequestError("TTB returned invalid timetable session data.") from error


def _course_cache_path(course_code: str) -> Path:
    key = hashlib.sha256(course_code.encode("utf-8")).hexdigest()
    return TTB_CACHE_DIR / f"{key}.json"


def _legacy_course_cache_paths(course_code: str) -> list[Path]:
    paths = []
    for section_code in ("H", "Y"):
        key = hashlib.sha256(
            f"{course_code}|{section_code}".encode("utf-8")
        ).hexdigest()
        paths.append(TTB_CACHE_DIR / f"{key}.json")
    return paths


def _read_course_cache(cache_path: Path) -> dict[str, Any] | None:
    try:
        with cache_path.open(encoding="utf-8") as file:
            cached = json.load(file)
    except FileNotFoundError:
        return None
    except (json.JSONDecodeError, UnicodeDecodeError) as error:
        logger.warning("Ignoring invalid TTB cache file %s: %s", cache_path, error)
        return None
    except OSError as error:
        raise TTBRequestError("Could not read the saved TTB course cache.") from error

    if not isinstance(cached, dict) or not isinstance(
        cached.get("offerings"), dict
    ):
        logger.warning("Ignoring malformed TTB cache file %s.", cache_path)
        return None

    cached_at = cached.get("cached_at")
    if isinstance(cached_at, bool) or not isinstance(cached_at, (int, float)):
        logger.warning(
            "Ignoring TTB cache file without a valid timestamp: %s", cache_path
        )
        return None
    ttl = (
        TTB_NOT_FOUND_CACHE_TTL_SECONDS
        if cached.get("not_found")
        else TTB_DISK_CACHE_TTL_SECONDS
    )
    if time.time() - cached_at > ttl or cached_at > time.time() + 60:
        return None
    return cached


def _write_course_cache(cache_path: Path, cached: dict[str, Any]) -> None:
    temp_path = None
    try:
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=cache_path.parent,
            prefix=f"{cache_path.stem}.",
            suffix=".tmp",
            delete=False,
        ) as file:
            temp_path = Path(file.name)
            json.dump(cached, file, separators=(",", ":"))
        os.replace(temp_path, cache_path)
    except OSError as error:
        if temp_path is not None:
            try:
                temp_path.unlink()
            except FileNotFoundError:
                pass
            except OSError as cleanup_error:
                logger.warning(
                    "Could not remove temporary TTB cache file: %s",
                    cleanup_error,
                )
        raise TTBRequestError("Could not save the TTB course cache.") from error


def _load_or_fetch_course_snapshot(
    course_code: str,
    course_title: str,
) -> dict[str, Any]:
    cache_path = _course_cache_path(course_code)
    with _TTB_DISK_CACHE_LOCK:
        cached = _read_course_cache(cache_path)
        if cached is None or cached.get("not_found"):
            for legacy_path in _legacy_course_cache_paths(course_code):
                legacy_cached = _read_course_cache(legacy_path)
                if legacy_cached is not None and not legacy_cached.get(
                    "not_found"
                ):
                    if any(
                        isinstance(offering, dict)
                        for offering in legacy_cached["offerings"].values()
                    ):
                        _write_course_cache(cache_path, legacy_cached)
                        return legacy_cached
        if cached is not None:
            return cached

        sessions = [item["value"] for item in get_timetable_sessions()]
        try:
            response = fetch_course_by_code(course_code, sessions)
        except requests.Timeout as error:
            raise TTBTimeoutError(
                f"TTB did not return {course_code} in time."
            ) from error
        except requests.RequestException as error:
            raise TTBRequestError(
                f"Could not retrieve {course_code} from TTB."
            ) from error

        if not isinstance(response, dict):
            raise TTBRequestError(
                f"TTB returned invalid course data for {course_code}."
            )
        statuses = response.get("status", [])
        cached = {
            "cached_at": time.time(),
            "offerings": {},
        }
        ttb_not_found = (
            isinstance(statuses, list)
            and any(
                isinstance(status, dict) and status.get("code") == 4404
                for status in statuses
            )
        )
        if ttb_not_found:
            cached["not_found"] = True
            _write_course_cache(cache_path, cached)
            return cached

        payload = response.get("payload", {})
        pageable_course = (
            payload.get("pageableCourse")
            if isinstance(payload, dict)
            else None
        )
        courses = (
            pageable_course.get("courses")
            if isinstance(pageable_course, dict)
            else None
        )
        if not isinstance(courses, list):
            raise TTBRequestError(
                f"TTB returned invalid course data for {course_code}."
            )
        total = pageable_course.get("total")
        if isinstance(total, int) and total > len(courses):
            raise TTBRequestError(
                f"TTB returned incomplete course sections for {course_code}."
            )
        matching_courses = [
            course
            for course in courses
            if isinstance(course, dict) and course.get("code") == course_code
        ]
        if not matching_courses:
            cached["not_found"] = True
            _write_course_cache(cache_path, cached)
            return cached

        available_sessions = set(sessions)
        try:
            for course in matching_courses:
                course_sessions = course.get("sessions")
                if not isinstance(course_sessions, list):
                    raise ValueError("TTB returned invalid course sessions.")
                for session in course_sessions:
                    if (
                        not isinstance(session, str)
                        or "-" in session
                        or session not in available_sessions
                    ):
                        continue
                    offering = parse_course_offerings(course, session)
                    offering["title"] = offering["title"] or course_title
                    saved_offering = cached["offerings"].get(session)
                    if saved_offering is None:
                        cached["offerings"][session] = offering
                        continue

                    saved_offering["sessions"] = sorted(
                        set(saved_offering["sessions"]) | set(offering["sessions"])
                    )
                    saved_offering["tba_sections"] += offering["tba_sections"]
                    components = {
                        component["key"]: component
                        for component in saved_offering["components"]
                    }
                    for component in offering["components"]:
                        existing = components.get(component["key"])
                        if existing is None:
                            saved_offering["components"].append(component)
                            components[component["key"]] = component
                            continue
                        existing_sections = {
                            section["code"] for section in existing["sections"]
                        }
                        for section in component["sections"]:
                            if section["code"] not in existing_sections:
                                existing["sections"].append(section)
                                existing_sections.add(section["code"])
        except (KeyError, TypeError, ValueError) as error:
            raise TTBRequestError(
                f"TTB returned invalid section data for {course_code}."
            ) from error

        _write_course_cache(cache_path, cached)
        return cached


def get_course_offerings(
    course_code: str,
    session: str,
    course_title: str,
    description: str,
) -> dict[str, Any]:
    """Load saved course sections or fetch and save them once for all sessions."""
    cache_key = (course_code, session)
    now = time.monotonic()
    with _TTB_CACHE_LOCK:
        cached = _TTB_CACHE.get(cache_key)
        if cached and now - cached[0] < TTB_CACHE_TTL_SECONDS:
            _TTB_CACHE.move_to_end(cache_key)
            result = deepcopy(cached[1])
        else:
            result = None

    if result is None:
        snapshot = _load_or_fetch_course_snapshot(course_code, course_title)
        if snapshot.get("not_found"):
            raise TTBNotFoundError(
                f"No current TTB offerings were found for {course_code}."
            )
        result = deepcopy(snapshot["offerings"].get(session))
        if result is None:
            raise TTBNotFoundError(
                f"{course_code} is not offered in the selected TTB session."
            )
        with _TTB_CACHE_LOCK:
            _TTB_CACHE[cache_key] = (time.monotonic(), deepcopy(result))
            _TTB_CACHE.move_to_end(cache_key)
            while len(_TTB_CACHE) > TTB_CACHE_MAX_SIZE:
                _TTB_CACHE.popitem(last=False)

    if session not in result["sessions"]:
        raise TTBNotFoundError(
            f"{course_code} is not offered in the selected TTB session."
        )
    result["title"] = result["title"] or course_title
    result["description"] = description
    return result


def get_options() -> dict[str, Any]:
    """Return the bundled sample queries and available ranking options."""
    data_files = {}
    for path in sorted(DATA_DIR.glob("*.json")):
        with path.open(encoding="utf-8") as file:
            data_files[path.name] = json.load(file)

    return {
        "data_files": data_files,
        "postprocess": [
            {"name": name, "label": entry[3]}
            for name, entry in pp_template.LOOKUP.items()
        ],
        "effect_catalog": get_effect_catalog(),
    }


def _validate_section(section: str, course: str) -> None:
    if not section:
        return

    position = 0
    while position < len(section):
        match = SECTION_PART.match(section, position)
        if match is None:
            raise ValueError(f"Invalid section time '{section}' for {course}.")

        start, end = int(match[2][:2]), int(match[2][2:])
        if start >= end or end > 24:
            raise ValueError(f"Invalid section time '{section}' for {course}.")
        position = match.end()


def _validate_query(
    query: Any,
) -> dict[str, list[str | dict[str, Any]]]:
    if not isinstance(query, dict) or not query:
        raise ValueError("Course data must be a non-empty JSON object.")

    for course, sections in query.items():
        if not isinstance(course, str) or not course.strip():
            raise ValueError("Each course must have a non-empty name.")
        if not isinstance(sections, list):
            raise ValueError(f"Sections for {course} must be a list.")
        for section in sections:
            if isinstance(section, str):
                _validate_section(section, course)
                continue
            if not isinstance(section, dict):
                raise ValueError(
                    f"Sections for {course} must contain times or section objects."
                )
            if not isinstance(section.get("code"), str) or not section["code"]:
                raise ValueError(f"Each section for {course} needs a section code.")
            meetings = section.get("meetings")
            if not isinstance(meetings, list):
                raise ValueError(f"Meetings for {course} must be a list.")
            for meeting in meetings:
                if not isinstance(meeting, dict):
                    raise ValueError(f"Meetings for {course} must be objects.")
                day = meeting.get("day")
                start = meeting.get("start")
                end = meeting.get("end")
                if (
                    isinstance(day, bool)
                    or not isinstance(day, int)
                    or not 0 <= day < 5
                    or isinstance(start, bool)
                    or not isinstance(start, int)
                    or isinstance(end, bool)
                    or not isinstance(end, int)
                    or not 0 <= start < end <= 24 * 60
                    or start % TimeWeek.SLOT_MINUTES
                    or end % TimeWeek.SLOT_MINUTES
                ):
                    raise ValueError(
                        f"Invalid meeting time for section {section['code']}."
                    )

    return query


def _construct_section(name: str, timeframe: TimeWeek) -> Section:
    blocks = []
    position = 0
    while position < len(name):
        match = SECTION_PART.match(name, position)
        if match is None:
            raise ValueError(f"Invalid section time '{name}'.")
        days, time = match.groups()
        for day in days:
            blocks.extend(timeframe.gets(DAY_CODES[day] + time))
        position = match.end()
    return Section(name, blocks)


def _construct_course_section(
    section: str | dict[str, Any], timeframe: TimeWeek
) -> Section:
    if isinstance(section, str):
        return _construct_section(section, timeframe)
    blocks = []
    for meeting in section["meetings"]:
        blocks.extend(
            timeframe.get_minutes(
                meeting["day"], meeting["start"], meeting["end"]
            )
        )
    return Section(section["code"], blocks)


def _get_slot_minutes(query: dict[str, list[str | dict[str, Any]]]) -> int:
    for sections in query.values():
        for section in sections:
            if not isinstance(section, dict):
                continue
            for meeting in section["meetings"]:
                if meeting["start"] % 60 or meeting["end"] % 60:
                    return TimeWeek.SLOT_MINUTES
    return 60


def _get_section_cells(
    query: dict[str, list[str | dict[str, Any]]], timeframe: TimeWeek
) -> dict[str, dict[str, list[dict[str, int]]]]:
    section_cells: dict[str, dict[str, list[dict[str, int]]]] = {}
    for course, sections in query.items():
        course_cells = section_cells.setdefault(course, {})
        for section in sections:
            built_section = _construct_course_section(section, timeframe)
            cells = set()
            for block in built_section.blocks:
                day, minute_of_day = (
                    value.strip() for value in block.name.split("|")
                )
                hour, minute = (int(value) for value in minute_of_day.split(":"))
                slot = (
                    hour * timeframe.SLOTS_PER_HOUR
                    + minute // timeframe.SLOT_MINUTES
                )
                cells.add((slot, int(day)))
            course_cells[built_section.name] = [
                {"slot": slot, "day": day}
                for slot, day in sorted(cells)
            ]
    return section_cells


def _schedule_payload(
    schedule: Schedule,
    index: int,
    engine_rank: int,
    scores: list[Any],
    filter_stats: list[float | bool],
) -> dict:

    return {
        "index": index,
        "engine_rank": engine_rank,
        "assignment": [
            {"course": course, "section": section.name}
            for course, section in schedule.assignment.items()
        ],
        "scores": scores,
        "filter_stats": filter_stats,
    }


def solve_schedule(
    query: Any,
    postprocess: Any = None,
    limit: Any = 24,
    group_by: Any = None,
    max_schedules: Any = MAX_SCHEDULES,
    engine_effects: Any = None,
) -> dict[str, Any]:
    """Validate and solve a course query, returning ranked schedules and grids."""
    validated_query = _validate_query(query)

    if postprocess is None:
        postprocess = []
    if not isinstance(postprocess, list) or not all(
        isinstance(name, str) and name in pp_template.LOOKUP
        for name in postprocess
    ):
        raise ValueError("Post-processing options must be a list of known options.")
    engine_effects = validate_effect_rules(
        [] if engine_effects is None else engine_effects, validated_query
    )

    if isinstance(limit, bool) or not isinstance(limit, int):
        raise ValueError("Group limit must be an integer from 1 to 100.")
    if not 1 <= limit <= MAX_RESULT_LIMIT:
        raise ValueError("Group limit must be an integer from 1 to 100.")

    if isinstance(max_schedules, bool) or not isinstance(max_schedules, int):
        raise ValueError("Schedule limit must be a positive integer.")
    if max_schedules < 1:
        raise ValueError("Schedule limit must be a positive integer.")

    if group_by is None:
        group_by = []
    if not isinstance(group_by, list) or not all(
        isinstance(course, str) and course in validated_query
        for course in group_by
    ):
        raise ValueError("Groupable components must be course names in the query.")
    groupable_courses = set(group_by)

    timeframe = TimeWeek(_get_slot_minutes(validated_query))
    groups = [
        Group(
            course,
            [_construct_course_section(section, timeframe) for section in sections],
        )
        for course, sections in validated_query.items()
    ]
    section_cells = _get_section_cells(validated_query, timeframe)
    solver = SolverAll(timeframe, [], groups)
    engine_filters = [
        rule for rule in engine_effects if rule["action"] == "filter"
    ]
    schedules = solver.solve(
        max_schedules,
        schedule_filter=(
            (lambda schedule: filter_schedule(schedule, engine_filters))
            if engine_filters
            else None
        ),
        max_examined=(
            MAX_FILTERED_CANDIDATES if engine_filters else None
        ),
    )

    sort_chain = SortChain(raw_schedules=schedules)
    for name in postprocess:
        calc, selector, filtering, label = pp_template.LOOKUP[name]
        sort_chain.add_chain(calc, selector, filtering, label)
    rank_rules = [
        rule for rule in engine_effects if rule["action"] == "rank"
    ]
    if rank_rules:
        effect_scores = {}
        for schedule in schedules:
            facts = ScheduleFacts.from_schedule(schedule)
            effect_scores[id(schedule)] = [
                effect_score_from_facts(facts, rule) for rule in rank_rules
            ]
        for rank_index, rule in enumerate(rank_rules):
            sort_chain.add_rank(
                lambda schedule, index=rank_index: effect_scores[id(schedule)][
                    index
                ],
                rule["metric"],
            )
    results = sort_chain.evaluate()

    filter_stats_by_schedule: dict[int, list[float | bool]] = {}
    if engine_filters:
        for schedule in schedules:
            facts = ScheduleFacts.from_schedule(schedule)
            filter_stats_by_schedule[id(schedule)] = [
                effect_value_from_facts(facts, rule) for rule in engine_filters
            ]

    grouped_results: dict[
        tuple[tuple[str, str], ...], list[tuple[Schedule, list, int]]
    ] = {}
    for engine_rank, (schedule, scores) in enumerate(results, start=1):
        stable_sections = tuple(
            (course, schedule.assignment[course].name)
            for course in validated_query
            if course not in groupable_courses
        )
        grouped_results.setdefault(stable_sections, []).append(
            (schedule, scores, engine_rank)
        )

    groups = []
    ranked_groups = sorted(
        grouped_results.values(),
        key=lambda variants: variants[0][1],
    )
    for group_index, variants in enumerate(ranked_groups[:limit], start=1):
        first_schedule = variants[0][0]
        common_assignment = [
            {"course": course, "section": first_schedule.assignment[course].name}
            for course in validated_query
            if course not in groupable_courses
        ]
        groups.append(
            {
                "index": group_index,
                "common_assignment": common_assignment,
                "variants": [
                    _schedule_payload(
                        schedule,
                        variant_index,
                        engine_rank,
                        scores,
                        filter_stats_by_schedule.get(id(schedule), []),
                    )
                    for variant_index, (schedule, scores, engine_rank) in enumerate(
                        variants, start=1
                    )
                ],
            }
        )

    return {
        "count": len(grouped_results),
        "schedule_count": len(results),
        "truncated": solver.truncated,
        "slot_minutes": timeframe.SLOT_MINUTES,
        "groupable_courses": list(group_by),
        "ranking_rules": rank_rules,
        "filter_rules": engine_filters,
        "section_cells": section_cells,
        "groups": groups,
    }
