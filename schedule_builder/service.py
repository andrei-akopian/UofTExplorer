"""Schedule generation helpers for the UofTExplorer API."""

import json
import re
from pathlib import Path
from typing import Any

from . import pp_template
from .postprocessing import SortChain
from .scheduler import Group, Schedule, Section, SolverAll, TimeWeek

DATA_DIR = Path(__file__).resolve().parent / "data"
DAY_CODES = {"M": "0", "T": "1", "W": "2", "H": "3", "F": "4"}
SECTION_PART = re.compile(r"([MTWHF]+)(\d{4})")
MAX_RESULT_LIMIT = 100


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


def _validate_query(query: Any) -> dict[str, list[str]]:
    if not isinstance(query, dict) or not query:
        raise ValueError("Course data must be a non-empty JSON object.")

    for course, sections in query.items():
        if not isinstance(course, str) or not course.strip():
            raise ValueError("Each course must have a non-empty name.")
        if not isinstance(sections, list) or not all(
            isinstance(section, str) for section in sections
        ):
            raise ValueError(f"Sections for {course} must be a list of strings.")
        for section in sections:
            _validate_section(section, course)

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


def _schedule_payload(schedule: Schedule, index: int, scores: list[Any]) -> dict:
    days = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"]
    grid = [[[] for _ in range(15)] for _ in days]

    for course, section in schedule.assignment.items():
        for block in section.blocks:
            day_index, hour = (int(value.strip()) for value in block.name.split("|"))
            if 7 <= hour <= 21:
                grid[day_index][hour - 7].append(course)

    return {
        "index": index,
        "assignment": [
            {"course": course, "section": section.name}
            for course, section in schedule.assignment.items()
        ],
        "days": days,
        "rows": [
            {"hour": f"{hour:02d}:00", "cells": cells}
            for hour, cells in zip(range(7, 22), zip(*grid))
        ],
        "scores": scores,
    }


def solve_schedule(
    query: Any,
    postprocess: Any = None,
    limit: Any = 24,
    group_by: Any = None,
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

    if isinstance(limit, bool) or not isinstance(limit, int):
        raise ValueError("Group limit must be an integer from 1 to 100.")
    if not 1 <= limit <= MAX_RESULT_LIMIT:
        raise ValueError("Group limit must be an integer from 1 to 100.")

    if group_by is None:
        group_by = []
    if not isinstance(group_by, list) or not all(
        isinstance(course, str) and course in validated_query
        for course in group_by
    ):
        raise ValueError("Groupable components must be course names in the query.")
    groupable_courses = set(group_by)

    timeframe = TimeWeek()
    groups = [
        Group(
            course,
            [_construct_section(section, timeframe) for section in sections],
        )
        for course, sections in validated_query.items()
    ]
    schedules = SolverAll(timeframe, [], groups).solve()

    sort_chain = SortChain(raw_schedules=schedules)
    for name in postprocess:
        calc, selector, filtering, label = pp_template.LOOKUP[name]
        sort_chain.add_chain(calc, selector, filtering, label)
    results = sort_chain.evaluate()

    grouped_results: dict[tuple[tuple[str, str], ...], list[tuple[Schedule, list]]] = {}
    for schedule, scores in results:
        stable_sections = tuple(
            (course, schedule.assignment[course].name)
            for course in validated_query
            if course not in groupable_courses
        )
        grouped_results.setdefault(stable_sections, []).append((schedule, scores))

    groups = []
    for group_index, variants in enumerate(
        list(grouped_results.values())[:limit], start=1
    ):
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
                    _schedule_payload(schedule, variant_index, scores)
                    for variant_index, (schedule, scores) in enumerate(
                        variants, start=1
                    )
                ],
            }
        )

    return {
        "count": len(grouped_results),
        "schedule_count": len(results),
        "groupable_courses": list(group_by),
        "groups": groups,
    }
