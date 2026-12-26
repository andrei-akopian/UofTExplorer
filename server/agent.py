"""
AI ADVISOR AGENT
Internal graph-querying and Path Explorer AI agent powered by the Google Gemini API.
Runs internal queries directly against CourseGraphContainer and the Z3 SAT solver,
returning grounded answers plus interactive 2D graph previews for the frontend.
"""

from __future__ import annotations

import json
import logging
import os
from typing import Any, Callable

from dotenv import load_dotenv
from google import genai
from google.genai import types

from core.algorithms import (
    compute_live_statistics,
    get_course_suggestions,
    get_department_suggestions,
    get_graph,
    get_postreq_course_set,
    get_prereq_course_set,
    get_program_suggestions,
    get_search_suggestions,
)
from core.constructor import construct_subgraph
from core.core import CourseGraphContainer, CourseNode
from core.deconstructor import deconstruct_course_graph
from core.sat_solvers import z3wrapper
import core.traversers as traversers

load_dotenv()

logger = logging.getLogger(__name__)

DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite"
MAX_TOOL_TURNS = 8
MAX_HISTORY_MESSAGES = 20
MAX_PREVIEW_COURSE_NODES = 180

SYSTEM_INSTRUCTION = """You are the UofT Explorer AI Advisor — a helpful, accurate academic course-planning assistant for the Faculty of Arts & Science at the University of Toronto.

You have direct access to UofT Explorer's internal course graph engine and Z3 SAT-based Path Explorer solver via tools.

Core rules:
1. ALWAYS use your tools to verify course codes, prerequisites, corequisites, exclusions, breadth categories, CR/NCR eligibility, program courses, unlocked courses, and optimal course paths. Never guess or rely on memorized prerequisite rules.
2. UofT Arts & Science course codes are 8 characters like CSC148H1, MAT137Y1, STA257H1 (3-letter department + 3 digits + H/Y + 1). If a user writes a short code like "CSC148" or asks about a topic like "machine learning" or "computer science specialist", look it up with `search_catalog` or `get_course_details` first. If a course code is not found and a tool returns `suggestions`, those may be renamed/successor courses in the current calendar (e.g. MAT137Y1 -> MAT148H1/MAT149H1); mention that clearly to the user and check the suggested courses if helpful.
3. For course planning questions:
   - "How do I get to course X?" / "What do I need to take to unlock X (avoiding Y)?" -> use `find_optimal_path`.
   - "What can I take next after completing X, Y?" / "What courses am I eligible for?" -> use `find_unlocked_courses`.
   - "Tell me about course X" -> use `get_course_details`.
   - "Show me the graph / prerequisites / postrequisites of X" -> use `query_graph` or `get_prerequisites_and_postrequisites`.
   - "Find courses matching breadth / department / level / CR/NCR / no prereqs / keyword" -> use `filter_courses`.
   - "What courses are in program X?" -> search with `search_catalog` (category="program") if needed, then `get_program_info`.
   - "How many courses/departments/stats overall?" -> use `get_global_stats`.
4. Be concise, clear, and well-structured with Markdown (bullet lists, bold course codes like `CSC148H1`).
5. When presenting an optimal path from `find_optimal_path`, distinguish between courses the student has already completed, additional prerequisite/corequisite courses they need to take, and their target desired courses. Mention any relevant corequisites or exclusions returned by the tools.
6. Note that UofT Explorer data is sourced from the Arts & Science Academic Calendar and does not reflect real-time timetable availability, enrollment caps, or special departmental permissions; remind students to double-check official degree requirements when appropriate (briefly, without being repetitive).
"""

TOOL_LABELS: dict[str, str] = {
    "search_catalog": "Catalog Search",
    "get_course_details": "Course Details",
    "query_graph": "Graph Query",
    "filter_courses": "Filter Courses",
    "get_prerequisites_and_postrequisites": "Prereq / Postreq Traversal",
    "find_optimal_path": "Path Explorer: Optimal Path",
    "find_unlocked_courses": "Path Explorer: Unlocked Courses",
    "get_program_info": "Program Graph Query",
    "get_global_stats": "Global Statistics",
}


def get_api_key() -> str | None:
    """Return the configured Gemini API key from the environment."""
    # Re-load .env if not yet populated in process env (helpful during local dev)
    if not os.environ.get("GEMINI_API_KEY") and not os.environ.get("GOOGLE_API_KEY"):
        load_dotenv(override=False)
    key = (
        os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY") or ""
    ).strip()
    if not key or key == "your_gemini_api_key_here":
        return None
    return key


def get_model_name() -> str:
    """Return the configured Gemini model name."""
    model = (os.environ.get("GEMINI_MODEL") or DEFAULT_GEMINI_MODEL).strip()
    return model or DEFAULT_GEMINI_MODEL


def get_agent_status() -> dict[str, Any]:
    """Return configuration status for the AI Advisor."""
    return {
        "configured": get_api_key() is not None,
        "model": get_model_name(),
    }


def _resolve_course_code(
    container: CourseGraphContainer, raw_code: str
) -> tuple[str | None, list[str]]:
    """
    Resolve a user-supplied course code to an exact key in container.graph.courses.
    Supports shorthand codes like 'CSC148' -> 'CSC148H1' when unambiguous.
    """
    code = (raw_code or "").strip().upper()
    if not code:
        return None, []
    if code in container.graph.courses:
        return code, []

    # Try common ArtSci suffixes if user omitted H1/Y1
    candidates = [
        f"{code}{suffix}"
        for suffix in ("H1", "Y1", "1")
        if f"{code}{suffix}" in container.graph.courses
    ]
    if len(candidates) == 1:
        return candidates[0], []
    if len(candidates) > 1:
        return None, candidates

    suggestions = [
        item["code"] for item in get_course_suggestions(container, code)[:5]
    ]
    return None, suggestions


def _format_course_brief(
    container: CourseGraphContainer, course: CourseNode
) -> dict[str, Any]:
    """Return a compact, LLM-friendly summary dictionary for a CourseNode."""
    breadths = [
        container.breadths.get(str(br), f"Breadth {br}")
        for br, val in course.data.breadth.items()
        if val != 0
    ]
    prereq_orig = (
        course.data.original_requisite_strings.get("prerequisites", "")
        .removeprefix("Prerequisites:")
        .strip()
    )
    coreq_orig = (
        course.data.original_requisite_strings.get("corequisites", "")
        .removeprefix("Corequisites:")
        .strip()
    )
    excl_orig = (
        course.data.original_requisite_strings.get("exclusions", "")
        .removeprefix("Exclusions:")
        .strip()
    )
    return {
        "code": course.code,
        "title": course.data.title,
        "department": course.data.code_split[0] if course.data.code_split else "",
        "cr_ncr_eligible": course.data.cr_ncr,
        "breadth": breadths,
        "prerequisites": prereq_orig or None,
        "corequisites": coreq_orig or None,
        "exclusions": excl_orig or None,
    }


def _strip_prefix(raw: str, prefix: str) -> str | None:
    if not raw:
        return None
    cleaned = raw.removeprefix(prefix).strip()
    return cleaned or None


def _build_tool_declarations() -> list[types.FunctionDeclaration]:
    """Define the Gemini tool schemas for internal graph and Path Explorer queries."""
    return [
        types.FunctionDeclaration(
            name="search_catalog",
            description=(
                "Search UofT Faculty of Arts & Science courses, programs, and departments "
                "by keyword, code prefix, or title. Use this first when the user mentions "
                "a subject, topic, or partial course/program name."
            ),
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "query": types.Schema(
                        type=types.Type.STRING,
                        description="Search text such as 'CSC', 'machine learning', 'computer science', or 'MAT237'.",
                    ),
                    "category": types.Schema(
                        type=types.Type.STRING,
                        description="Category to search: 'all', 'course', 'program', or 'department'. Defaults to 'all'.",
                        enum=["all", "course", "program", "department"],
                    ),
                    "limit": types.Schema(
                        type=types.Type.INTEGER,
                        description="Maximum number of results to return (default 20, max 50).",
                    ),
                },
                required=["query"],
            ),
        ),
        types.FunctionDeclaration(
            name="get_course_details",
            description=(
                "Get complete details about a specific UofT course (title, description, "
                "prerequisites, corequisites, exclusions, breadth requirements, CR/NCR "
                "eligibility, hours, class size, and programs that include it) and load its "
                "prerequisite graph preview."
            ),
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "course_code": types.Schema(
                        type=types.Type.STRING,
                        description="The course code, e.g. 'CSC148H1' or 'MAT237Y1'.",
                    ),
                },
                required=["course_code"],
            ),
        ),
        types.FunctionDeclaration(
            name="query_graph",
            description=(
                "Run an internal UofT Explorer graph query for a course code, program code, "
                "or 3-letter department code. Returns live graph statistics, course list, "
                "and renders the interactive 2D graph preview."
            ),
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "query": types.Schema(
                        type=types.Type.STRING,
                        description="A course code (e.g. 'MAT332H1'), program code (e.g. 'ASSPE1689'), or department code (e.g. 'CSC').",
                    ),
                },
                required=["query"],
            ),
        ),
        types.FunctionDeclaration(
            name="filter_courses",
            description=(
                "Filter courses across the UofT course graph by department, breadth category (1-5), "
                "CR/NCR eligibility, course level (100/200/300/400), keyword in title/description, "
                "and/or whether the course has no prerequisites."
            ),
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "department": types.Schema(
                        type=types.Type.STRING,
                        description="Optional 3-letter department code, e.g. 'CSC', 'PHL', 'MAT'.",
                    ),
                    "breadth": types.Schema(
                        type=types.Type.STRING,
                        description="Optional breadth category number: '1', '2', '3', '4', or '5'.",
                        enum=["1", "2", "3", "4", "5"],
                    ),
                    "cr_ncr_eligible": types.Schema(
                        type=types.Type.STRING,
                        description="Filter by CR/NCR eligibility: 'any', 'eligible', or 'ineligible'.",
                        enum=["any", "eligible", "ineligible"],
                    ),
                    "level": types.Schema(
                        type=types.Type.INTEGER,
                        description="Optional course level: 100, 200, 300, or 400 (0 means any level).",
                    ),
                    "keyword": types.Schema(
                        type=types.Type.STRING,
                        description="Optional keyword to match in course title or description.",
                    ),
                    "no_prereqs_only": types.Schema(
                        type=types.Type.BOOLEAN,
                        description="If true, return only courses with no prerequisites.",
                    ),
                    "limit": types.Schema(
                        type=types.Type.INTEGER,
                        description="Maximum number of courses to return (default 25, max 50).",
                    ),
                },
            ),
        ),
        types.FunctionDeclaration(
            name="get_prerequisites_and_postrequisites",
            description=(
                "Traverse the internal course graph from a given course to find its ancestor "
                "prerequisites and/or descendant postrequisites (courses that depend on it), "
                "and render the resulting subgraph."
            ),
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "course_code": types.Schema(
                        type=types.Type.STRING,
                        description="Course code to traverse from, e.g. 'CSC148H1'.",
                    ),
                    "direction": types.Schema(
                        type=types.Type.STRING,
                        description="Traversal direction: 'prereqs', 'postreqs', or 'both'. Defaults to 'both'.",
                        enum=["prereqs", "postreqs", "both"],
                    ),
                    "max_depth": types.Schema(
                        type=types.Type.INTEGER,
                        description="Maximum traversal depth for prerequisites (default 2; use -1 for full prerequisite chain).",
                    ),
                },
                required=["course_code"],
            ),
        ),
        types.FunctionDeclaration(
            name="find_optimal_path",
            description=(
                "Run UofT Explorer's Path Explorer Z3 SAT solver to find the shortest valid set "
                "of courses to take in order to satisfy all prerequisites and corequisites for "
                "one or more desired target courses, given completed courses and courses to avoid."
            ),
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "desired_courses": types.Schema(
                        type=types.Type.ARRAY,
                        items=types.Schema(type=types.Type.STRING),
                        description="List of target course codes the student wants to take, e.g. ['CSC373H1'].",
                    ),
                    "completed_courses": types.Schema(
                        type=types.Type.ARRAY,
                        items=types.Schema(type=types.Type.STRING),
                        description="Optional list of course codes already completed, e.g. ['CSC108H1', 'MAT137Y1'].",
                    ),
                    "avoided_courses": types.Schema(
                        type=types.Type.ARRAY,
                        items=types.Schema(type=types.Type.STRING),
                        description="Optional list of course codes to avoid taking, e.g. ['MAT157Y1'].",
                    ),
                },
                required=["desired_courses"],
            ),
        ),
        types.FunctionDeclaration(
            name="find_unlocked_courses",
            description=(
                "Run UofT Explorer's Path Explorer eligibility check to discover all courses "
                "whose prerequisites, corequisites, and exclusions are immediately satisfied "
                "by a given list of completed courses. Optionally filter by department."
            ),
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "completed_courses": types.Schema(
                        type=types.Type.ARRAY,
                        items=types.Schema(type=types.Type.STRING),
                        description="List of completed course codes, e.g. ['CSC148H1', 'CSC165H1'].",
                    ),
                    "department": types.Schema(
                        type=types.Type.STRING,
                        description="Optional 3-letter department filter (e.g. 'CSC') to narrow unlocked courses.",
                    ),
                    "limit": types.Schema(
                        type=types.Type.INTEGER,
                        description="Maximum number of unlocked courses to list (default 40, max 80).",
                    ),
                },
                required=["completed_courses"],
            ),
        ),
        types.FunctionDeclaration(
            name="get_program_info",
            description=(
                "Get detailed information about a UofT Arts & Science program by its program code "
                "(e.g. 'ASSPE1689'), including its title, live statistics, courses in the program "
                "subgraph, and interactive 2D graph preview."
            ),
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "program_code": types.Schema(
                        type=types.Type.STRING,
                        description="The program code, e.g. 'ASSPE1689' or 'ASMAJ1689'.",
                    ),
                },
                required=["program_code"],
            ),
        ),
        types.FunctionDeclaration(
            name="get_global_stats",
            description=(
                "Retrieve precomputed Faculty of Arts & Science global statistics "
                "(total courses, requisites, programs, breadth distributions, etc.)."
            ),
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={},
            ),
        ),
    ]


class _AgentToolRunner:
    """Executes internal graph and Path Explorer tools and tracks preview state."""

    def __init__(
        self,
        container: CourseGraphContainer,
        global_stats_loader: Callable[[], dict[str, Any]],
    ) -> None:
        self.container = container
        self.global_stats_loader = global_stats_loader
        self.tool_logs: list[dict[str, Any]] = []
        self.latest_graph_preview: dict[str, Any] | None = None

    def dispatch(self, name: str, args: dict[str, Any]) -> dict[str, Any]:
        handlers: dict[str, Callable[..., dict[str, Any]]] = {
            "search_catalog": self._search_catalog,
            "get_course_details": self._get_course_details,
            "query_graph": self._query_graph,
            "filter_courses": self._filter_courses,
            "get_prerequisites_and_postrequisites": self._get_prereqs_and_postreqs,
            "find_optimal_path": self._find_optimal_path,
            "find_unlocked_courses": self._find_unlocked_courses,
            "get_program_info": self._get_program_info,
            "get_global_stats": self._get_global_stats,
        }
        handler = handlers.get(name)
        if handler is None:
            result = {"error": f"Unknown tool: {name}"}
            self.tool_logs.append(
                {
                    "name": name,
                    "label": name,
                    "args": args,
                    "summary": result["error"],
                }
            )
            return result

        try:
            result, summary = handler(**args)
        except Exception as exc:
            logger.exception("Error running agent tool %s", name)
            result = {"error": f"Tool execution error: {exc}"}
            summary = f"Failed: {exc}"

        self.tool_logs.append(
            {
                "name": name,
                "label": TOOL_LABELS.get(name, name),
                "args": args,
                "summary": summary,
            }
        )
        return result

    def _set_preview(
        self,
        *,
        title: str,
        subtitle: str,
        source_tool: str,
        graph_data: dict[str, Any] | None,
        open_in_graph_query: str | None = None,
        path_explorer_state: dict[str, Any] | None = None,
        too_large_note: str | None = None,
    ) -> None:
        self.latest_graph_preview = {
            "title": title,
            "subtitle": subtitle,
            "source_tool": source_tool,
            "graph_data": graph_data,
            "open_in_graph_query": open_in_graph_query,
            "path_explorer_state": path_explorer_state,
            "too_large_note": too_large_note,
        }

    def _search_catalog(
        self, query: str = "", category: str = "all", limit: int = 20
    ) -> tuple[dict[str, Any], str]:
        q = (query or "").strip()
        capped = max(1, min(int(limit or 20), 50))
        cat = (category or "all").lower()

        if cat == "course":
            matches = get_course_suggestions(self.container, q)[:capped]
        elif cat == "program":
            matches = get_program_suggestions(self.container, q)[:capped]
        elif cat == "department":
            matches = get_department_suggestions(self.container, q)[:capped]
        else:
            all_matches = get_search_suggestions(
                self.container,
                q.upper(),
                {"departments": 10, "programs": 15, "courses": capped},
            )
            matches = [m for m in all_matches if m.get("code") != "all"][:capped]

        return (
            {"query": q, "category": cat, "count": len(matches), "results": matches},
            f"Found {len(matches)} match(es) for '{q}'",
        )

    def _get_course_details(self, course_code: str = "") -> tuple[dict[str, Any], str]:
        resolved, suggestions = _resolve_course_code(self.container, course_code)
        if not resolved:
            return (
                {
                    "error": f"Course '{course_code}' not found.",
                    "suggestions": suggestions,
                },
                f"Course '{course_code}' not found",
            )

        course = self.container.graph.courses[resolved]
        programs = [
            {"code": pcode, "title": prog.title}
            for pcode, prog in sorted(course.program_backlinks.items())
        ]
        hours = {k: v for k, v in course.data.hours.items() if v}
        breadths = [
            self.container.breadths.get(str(br), f"Breadth {br}")
            for br, val in course.data.breadth.items()
            if val != 0
        ]

        # Build prerequisite graph preview for this course
        graph_data = get_graph(self.container, resolved)
        course_count = graph_data["live_stats"]["Number of courses"]
        self._set_preview(
            title=f"{resolved}: {course.data.title}",
            subtitle=f"Prerequisite graph ({course_count} course{'s' if course_count != 1 else ''})",
            source_tool="get_course_details",
            graph_data=graph_data if course_count <= MAX_PREVIEW_COURSE_NODES else None,
            open_in_graph_query=resolved,
            too_large_note=(
                f"Graph has {course_count} courses; open in 2D Graph to inspect the full view."
                if course_count > MAX_PREVIEW_COURSE_NODES
                else None
            ),
        )

        detail = {
            "code": resolved,
            "title": course.data.title,
            "description": course.data.description,
            "department": course.data.code_split[0] if course.data.code_split else "",
            "department_name": self.container.departments.get(
                course.data.code_split[0] if course.data.code_split else "", ""
            ),
            "cr_ncr_eligible": course.data.cr_ncr,
            "hours": hours,
            "breadth": breadths,
            "class_size": course.data.class_size,
            "previous_course_codes": course.data.previous_course_codes,
            "url": course.to_url(),
            "prerequisites_original": _strip_prefix(
                course.data.original_requisite_strings.get("prerequisites", ""),
                "Prerequisites:",
            ),
            "prerequisites_logic": course.prereqs.simple_hash if course.prereqs else None,
            "corequisites_original": _strip_prefix(
                course.data.original_requisite_strings.get("corequisites", ""),
                "Corequisites:",
            ),
            "corequisites_logic": course.coreqs.simple_hash if course.coreqs else None,
            "exclusions_original": _strip_prefix(
                course.data.original_requisite_strings.get("exclusions", ""),
                "Exclusions:",
            ),
            "exclusions_logic": course.exclusions.simple_hash
            if course.exclusions
            else None,
            "total_prereq_subgraph_courses": course_count,
            "programs_count": len(programs),
            "programs_sample": programs[:20],
        }
        return detail, f"Loaded details & prereq graph for {resolved}"

    def _query_graph(self, query: str = "") -> tuple[dict[str, Any], str]:
        q = (query or "").strip()
        if not q:
            return {"error": "Query cannot be empty."}, "Empty graph query"

        q_upper = q.upper()
        if q_upper == "ALL":
            stats = compute_live_statistics(self.container.graph, self.container)
            return (
                {
                    "query": "all",
                    "type": "all",
                    "live_stats": stats,
                    "note": "Full Faculty of Arts & Science graph is too large for inline preview.",
                },
                "Loaded full graph statistics",
            )

        # Allow short course codes to resolve gracefully
        target_query = q_upper
        if (
            target_query not in self.container.departments
            and target_query not in self.container.programs
            and target_query not in self.container.graph.courses
        ):
            resolved, suggestions = _resolve_course_code(self.container, q_upper)
            if resolved:
                target_query = resolved
            else:
                prog_matches = get_program_suggestions(self.container, q)[:5]
                dept_matches = get_department_suggestions(self.container, q)[:5]
                return (
                    {
                        "error": f"No course, program, or department matched '{q}'.",
                        "course_suggestions": suggestions,
                        "program_suggestions": [
                            {"code": p["code"], "title": p["title"]}
                            for p in prog_matches
                        ],
                        "department_suggestions": [
                            {"code": d["code"], "title": d["title"]}
                            for d in dept_matches
                        ],
                    },
                    f"No graph match for '{q}'",
                )

        graph_data = get_graph(self.container, target_query)
        curr_query = graph_data["curr_query"]
        live_stats = graph_data["live_stats"]
        course_nodes = [
            n for n in graph_data["nodes"] if n.get("label") not in ("AND", "OR")
        ]
        course_count = len(course_nodes)

        self._set_preview(
            title=f"{curr_query['code']}: {curr_query['name']}",
            subtitle=f"{curr_query['type'].capitalize()} graph ({course_count} courses)",
            source_tool="query_graph",
            graph_data=graph_data if course_count <= MAX_PREVIEW_COURSE_NODES else None,
            open_in_graph_query=target_query,
            too_large_note=(
                f"This {curr_query['type']} graph has {course_count} courses, which is large for inline preview. Use 'Open in 2D Graph' to explore it."
                if course_count > MAX_PREVIEW_COURSE_NODES
                else None
            ),
        )

        sample_courses = [
            {
                "code": n["code"],
                "title": n.get("title", ""),
                "prerequisites": n.get("prerequisites"),
            }
            for n in sorted(course_nodes, key=lambda x: x.get("code", ""))[:40]
        ]

        return (
            {
                "query": target_query,
                "curr_query": curr_query,
                "live_stats": live_stats,
                "total_courses_in_graph": course_count,
                "courses_sample": sample_courses,
                "truncated": course_count > len(sample_courses),
            },
            f"Queried {curr_query['type']} graph '{target_query}' ({course_count} courses)",
        )

    def _filter_courses(
        self,
        department: str = "",
        breadth: str = "",
        cr_ncr_eligible: str = "any",
        level: int = 0,
        keyword: str = "",
        no_prereqs_only: bool = False,
        limit: int = 25,
    ) -> tuple[dict[str, Any], str]:
        dept = (department or "").strip().upper()
        br = str(breadth or "").strip()
        cr_ncr = (cr_ncr_eligible or "any").strip().lower()
        lvl = int(level or 0)
        kw = (keyword or "").strip().lower()
        capped = max(1, min(int(limit or 25), 50))

        def matches(course: CourseNode) -> bool:
            if dept and not course.is_in_department(dept):
                return False
            if br in {"1", "2", "3", "4", "5"} and not course.is_in_breadth(br):
                return False
            if cr_ncr in {"eligible", "ineligible"} and not course.matches_cr_ncr(
                cr_ncr
            ):
                return False
            if lvl in {100, 200, 300, 400}:
                parts = course.split_code()
                if not parts or not parts[1].isdigit():
                    return False
                course_num = int(parts[1])
                if not (lvl <= course_num < lvl + 100):
                    return False
            if no_prereqs_only and course.prereqs is not None:
                return False
            if kw:
                haystack = (
                    f"{course.code} {course.data.title} {course.data.description}"
                ).lower()
                if kw not in haystack:
                    return False
            return True

        filtered_dict = self.container.graph.get_filtered_courses([matches])[0]
        sorted_codes = sorted(filtered_dict.keys())
        total_matches = len(sorted_codes)
        shown_codes = sorted_codes[:capped]
        courses_list = [
            _format_course_brief(self.container, filtered_dict[c]) for c in shown_codes
        ]

        # Optionally show a compact subgraph if result set is reasonably sized
        if 0 < len(shown_codes) <= 40:
            preview_codes = shown_codes[:25]
            subgraph = construct_subgraph(
                self.container.graph,
                preview_codes,
                traversers.Targets(True, False, False, False),
            )
            if subgraph.num_courses() <= MAX_PREVIEW_COURSE_NODES:
                special = {c: self.container.graph.courses[c] for c in preview_codes}
                graph_data = deconstruct_course_graph(
                    subgraph,
                    filtered_courses=special,
                    breadths=self.container.breadths,
                )
                self._set_preview(
                    title=f"Filtered Courses ({total_matches} match{'es' if total_matches != 1 else ''})",
                    subtitle=f"Showing {len(preview_codes)} matched courses (green) and their prerequisites",
                    source_tool="filter_courses",
                    graph_data=graph_data,
                    open_in_graph_query=dept if dept in self.container.departments else None,
                )

        return (
            {
                "filters": {
                    "department": dept or None,
                    "breadth": br or None,
                    "cr_ncr_eligible": cr_ncr,
                    "level": lvl or None,
                    "keyword": kw or None,
                    "no_prereqs_only": bool(no_prereqs_only),
                },
                "total_matches": total_matches,
                "returned": len(courses_list),
                "courses": courses_list,
            },
            f"Filtered {total_matches} matching course(s)",
        )

    def _get_prereqs_and_postreqs(
        self,
        course_code: str = "",
        direction: str = "both",
        max_depth: int = 2,
    ) -> tuple[dict[str, Any], str]:
        resolved, suggestions = _resolve_course_code(self.container, course_code)
        if not resolved:
            return (
                {
                    "error": f"Course '{course_code}' not found.",
                    "suggestions": suggestions,
                },
                f"Course '{course_code}' not found",
            )

        dir_lower = (direction or "both").lower()
        depth_arg = -10 if int(max_depth) < 0 else int(max_depth)
        prereqs: list[str] = []
        postreqs: list[str] = []

        if dir_lower in ("prereqs", "both"):
            prereq_set = get_prereq_course_set(
                self.container.graph, resolved, max_depth=depth_arg
            )
            prereq_set.discard(resolved)
            prereqs = sorted(prereq_set)

        if dir_lower in ("postreqs", "both"):
            postreq_set = get_postreq_course_set(self.container.graph, [resolved])
            postreq_set.discard(resolved)
            postreqs = sorted(postreq_set)

        # Build visual subgraph centered on resolved course
        targets = traversers.Targets(
            prereq=dir_lower in ("prereqs", "both"),
            coreq=dir_lower in ("prereqs", "both"),
            excl=False,
            postreq=dir_lower in ("postreqs", "both"),
        )
        subgraph = construct_subgraph(self.container.graph, [resolved], targets)
        course_count = subgraph.num_courses()
        course_obj = self.container.graph.courses[resolved]
        graph_data = None
        too_large_note = None
        if course_count <= MAX_PREVIEW_COURSE_NODES:
            graph_data = deconstruct_course_graph(
                subgraph,
                special_courses={resolved: course_obj},
                breadths=self.container.breadths,
            )
        else:
            # Fall back to prerequisites-only subgraph if postreqs fan out hugely
            prereq_sub = construct_subgraph(
                self.container.graph,
                [resolved],
                traversers.Targets(True, True, False, False),
            )
            if prereq_sub.num_courses() <= MAX_PREVIEW_COURSE_NODES:
                graph_data = deconstruct_course_graph(
                    prereq_sub,
                    special_courses={resolved: course_obj},
                    breadths=self.container.breadths,
                )
                too_large_note = (
                    f"Full postreq fan-out has {course_count} courses; showing prerequisite subgraph instead."
                )
            else:
                too_large_note = f"Subgraph has {course_count} courses; open in 2D Graph for full exploration."

        self._set_preview(
            title=f"{resolved}: Prereqs & Postreqs",
            subtitle=f"{len(prereqs)} prerequisite(s), {len(postreqs)} descendant postrequisite(s)",
            source_tool="get_prerequisites_and_postrequisites",
            graph_data=graph_data,
            open_in_graph_query=resolved,
            too_large_note=too_large_note,
        )

        return (
            {
                "course": _format_course_brief(self.container, course_obj),
                "direction": dir_lower,
                "max_depth": max_depth,
                "prerequisites_count": len(prereqs),
                "prerequisites": [
                    {
                        "code": c,
                        "title": self.container.graph.courses[c].data.title,
                    }
                    for c in prereqs[:50]
                ],
                "postrequisites_count": len(postreqs),
                "postrequisites": [
                    {
                        "code": c,
                        "title": self.container.graph.courses[c].data.title,
                    }
                    for c in postreqs[:50]
                ],
            },
            f"Found {len(prereqs)} prereq(s) & {len(postreqs)} postreq(s) for {resolved}",
        )

    def _resolve_course_list(
        self, codes: list[str] | None
    ) -> tuple[list[str], dict[str, list[str]]]:
        resolved_list: list[str] = []
        invalid: dict[str, list[str]] = {}
        seen: set[str] = set()
        for raw in codes or []:
            res, suggs = _resolve_course_code(self.container, raw)
            if res:
                if res not in seen:
                    seen.add(res)
                    resolved_list.append(res)
            else:
                invalid[str(raw)] = suggs
        return resolved_list, invalid

    def _find_optimal_path(
        self,
        desired_courses: list[str] | None = None,
        completed_courses: list[str] | None = None,
        avoided_courses: list[str] | None = None,
    ) -> tuple[dict[str, Any], str]:
        desired, bad_desired = self._resolve_course_list(desired_courses)
        completed, bad_completed = self._resolve_course_list(completed_courses)
        avoided, bad_avoided = self._resolve_course_list(avoided_courses)

        all_invalid = {**bad_desired, **bad_completed, **bad_avoided}
        if all_invalid:
            return (
                {
                    "error": "One or more course codes were not found in the UofT Arts & Science catalog.",
                    "invalid_courses": all_invalid,
                },
                f"Invalid course code(s): {', '.join(all_invalid.keys())}",
            )

        if not desired:
            return (
                {"error": "At least one desired course code is required."},
                "No desired courses provided",
            )

        is_sat, _model_dict, true_courses = z3wrapper.solve_sat(
            self.container.graph, desired, completed, avoided
        )

        desired_set = set(desired)
        completed_set = set(completed)

        if not is_sat:
            return (
                {
                    "satisfiable": False,
                    "desired_courses": desired,
                    "completed_courses": completed,
                    "avoided_courses": avoided,
                    "message": "No valid path exists under the given avoided courses constraints.",
                },
                f"No valid path found for {', '.join(desired)}",
            )

        additional_to_take = sorted(
            c for c in true_courses if c not in completed_set and c not in desired_set
        )
        full_solution = sorted(true_courses)

        # Check if any chosen courses have exclusions overlapping with completed/planned courses
        planned_nodes = [
            self.container.graph.courses[c]
            for c in set(full_solution) | completed_set
        ]
        exclusion_warnings: list[str] = []
        for code in sorted(set(additional_to_take) | desired_set):
            node = self.container.graph.courses[code]
            if node.exclusions is not None and node.exclusions.is_satisfied(
                planned_nodes
            ):
                excl_text = _strip_prefix(
                    node.data.original_requisite_strings.get("exclusions", ""),
                    "Exclusions:",
                )
                exclusion_warnings.append(
                    f"{code} has exclusion(s) ({excl_text}) that may overlap with your completed/planned courses."
                )

        # Build Path Explorer graph visualization identical to /api/pathfind
        solution_selection = {
            c: self.container.graph.courses[c]
            for c in additional_to_take
        }
        target_selection = {
            c: self.container.graph.courses[c] for c in desired
        }
        subgraph = construct_subgraph(
            self.container.graph,
            list(desired_set),
            traversers.Targets(True, True, False, False),
        )
        course_count = subgraph.num_courses()
        graph_data = (
            deconstruct_course_graph(
                subgraph,
                solution_selection,
                target_selection,
                breadths=self.container.breadths,
            )
            if course_count <= MAX_PREVIEW_COURSE_NODES
            else None
        )

        self._set_preview(
            title=f"Path Explorer: {', '.join(desired)}",
            subtitle=(
                f"{len(additional_to_take)} additional course(s) needed"
                if additional_to_take
                else "All prerequisites already satisfied!"
            ),
            source_tool="find_optimal_path",
            graph_data=graph_data,
            open_in_graph_query=desired[0] if len(desired) == 1 else None,
            path_explorer_state={
                "tool": "pathfind",
                "completed": completed,
                "desired": desired,
                "avoided": avoided,
            },
            too_large_note=(
                f"Prerequisite graph has {course_count} courses; click 'Open in Path Explorer' for full view."
                if graph_data is None
                else None
            ),
        )

        return (
            {
                "satisfiable": True,
                "desired_courses": [
                    _format_course_brief(self.container, self.container.graph.courses[c])
                    for c in desired
                ],
                "completed_courses": completed,
                "avoided_courses": avoided,
                "additional_courses_to_take": [
                    _format_course_brief(self.container, self.container.graph.courses[c])
                    for c in additional_to_take
                ],
                "additional_course_codes": additional_to_take,
                "full_solution_codes": full_solution,
                "exclusion_warnings": exclusion_warnings,
            },
            f"Optimal path to {', '.join(desired)}: {len(additional_to_take)} additional course(s)",
        )

    def _find_unlocked_courses(
        self,
        completed_courses: list[str] | None = None,
        department: str = "",
        limit: int = 40,
    ) -> tuple[dict[str, Any], str]:
        completed, bad_completed = self._resolve_course_list(completed_courses)
        if bad_completed:
            return (
                {
                    "error": "One or more completed course codes were not found.",
                    "invalid_courses": bad_completed,
                },
                f"Invalid course code(s): {', '.join(bad_completed.keys())}",
            )
        if not completed:
            return (
                {"error": "At least one completed course code is required."},
                "No completed courses provided",
            )

        dept = (department or "").strip().upper()
        capped = max(1, min(int(limit or 40), 80))

        origin_nodes = {c: self.container.graph.courses[c] for c in completed}
        postreqs = self.container.graph.get_satisfied_courses(list(origin_nodes.values()))

        # Apply optional department filter
        if dept:
            filtered_postreqs = {
                code: node
                for code, node in postreqs.items()
                if node.is_in_department(dept)
            }
        else:
            filtered_postreqs = postreqs

        sorted_codes = sorted(filtered_postreqs.keys())
        total_unlocked = len(sorted_codes)
        shown_codes = sorted_codes[:capped]

        # Build visual subgraph (same engine as /api/get_immediate_postreqs, bounded for readability)
        preview_targets = sorted_codes[:40]
        graph_data = None
        too_large_note = None
        if preview_targets:
            subgraph = construct_subgraph(
                self.container.graph,
                preview_targets,
                traversers.Targets(True, True, False, False),
            )
            if subgraph.num_courses() <= MAX_PREVIEW_COURSE_NODES:
                solution_selection = {
                    code: filtered_postreqs[code] for code in preview_targets
                }
                graph_data = deconstruct_course_graph(
                    subgraph,
                    solution_selection,
                    origin_nodes,
                    breadths=self.container.breadths,
                )
            else:
                too_large_note = (
                    f"Unlocked graph has {subgraph.num_courses()} courses; open in Path Explorer to explore all."
                )

        dept_label = f" in {dept}" if dept else ""
        self._set_preview(
            title=f"Unlocked Courses{dept_label}",
            subtitle=f"{total_unlocked} course(s) unlocked by {', '.join(completed)}",
            source_tool="find_unlocked_courses",
            graph_data=graph_data,
            path_explorer_state={
                "tool": "postreqs",
                "completed": completed,
                "desired": [],
                "avoided": [],
            },
            too_large_note=too_large_note,
        )

        # Group counts by department so the LLM has the big picture even when truncated
        dept_counts: dict[str, int] = {}
        for code, node in postreqs.items():
            d = node.data.code_split[0] if node.data.code_split else "OTHER"
            dept_counts[d] = dept_counts.get(d, 0) + 1

        return (
            {
                "completed_courses": completed,
                "department_filter": dept or None,
                "total_unlocked_all_departments": len(postreqs),
                "total_unlocked_matching_filter": total_unlocked,
                "unlocked_by_department": dict(
                    sorted(dept_counts.items(), key=lambda kv: (-kv[1], kv[0]))[:15]
                ),
                "unlocked_courses": [
                    _format_course_brief(self.container, filtered_postreqs[c])
                    for c in shown_codes
                ],
                "truncated": total_unlocked > len(shown_codes),
            },
            f"Found {total_unlocked} unlocked course(s){dept_label}",
        )

    def _get_program_info(self, program_code: str = "") -> tuple[dict[str, Any], str]:
        code = (program_code or "").strip().upper()
        if code not in self.container.programs:
            suggestions = get_program_suggestions(self.container, code)[:5]
            return (
                {
                    "error": f"Program '{program_code}' not found.",
                    "suggestions": suggestions,
                },
                f"Program '{program_code}' not found",
            )

        program = self.container.programs[code]
        graph_data = get_graph(self.container, code)
        live_stats = graph_data["live_stats"]
        course_count = program.graph.num_courses()

        self._set_preview(
            title=f"{code}: {program.title}",
            subtitle=f"Program graph ({course_count} courses)",
            source_tool="get_program_info",
            graph_data=graph_data if course_count <= MAX_PREVIEW_COURSE_NODES else None,
            open_in_graph_query=code,
            too_large_note=(
                f"Program graph has {course_count} courses; click 'Open in 2D Graph' to view."
                if course_count > MAX_PREVIEW_COURSE_NODES
                else None
            ),
        )

        courses = [
            {"code": c, "title": program.graph.courses[c].data.title}
            for c in sorted(program.graph.courses.keys())[:50]
        ]

        return (
            {
                "code": program.code,
                "title": program.title,
                "artsci_type": program.artsci_type,
                "live_stats": live_stats,
                "total_courses": course_count,
                "courses_sample": courses,
                "truncated": course_count > len(courses),
            },
            f"Loaded program {code}: {program.title} ({course_count} courses)",
        )

    def _get_global_stats(self) -> tuple[dict[str, Any], str]:
        stats = self.global_stats_loader()
        return stats, "Loaded Arts & Science global statistics"


def run_agent_chat(
    container: CourseGraphContainer,
    global_stats_loader: Callable[[], dict[str, Any]],
    messages: list[dict[str, str]],
) -> dict[str, Any]:
    """
    Run a multi-turn AI Advisor conversation using the Google Gemini API
    with internal UofT Explorer graph and Path Explorer function calling.
    """
    api_key = get_api_key()
    if not api_key:
        raise RuntimeError(
            "GEMINI_API_KEY is not configured. Create a .env file in the project root "
            "with GEMINI_API_KEY=<your_key> (see .env.example) and restart the server."
        )

    if not messages:
        raise ValueError("Messages list cannot be empty.")

    model_name = get_model_name()
    client = genai.Client(api_key=api_key)

    # Convert incoming chat history into Gemini Content objects
    recent_messages = messages[-MAX_HISTORY_MESSAGES:]
    contents: list[types.Content] = []
    for msg in recent_messages:
        role = msg.get("role", "user")
        text = (msg.get("content") or "").strip()
        if not text:
            continue
        gemini_role = "model" if role in ("assistant", "model") else "user"
        contents.append(
            types.Content(
                role=gemini_role,
                parts=[types.Part.from_text(text=text)],
            )
        )

    if not contents or contents[-1].role != "user":
        raise ValueError("The last message must be a non-empty user message.")

    tool_declarations = _build_tool_declarations()
    config = types.GenerateContentConfig(
        system_instruction=SYSTEM_INSTRUCTION,
        tools=[types.Tool(function_declarations=tool_declarations)],
        automatic_function_calling=types.AutomaticFunctionCallingConfig(disable=True),
        temperature=0.2,
    )

    runner = _AgentToolRunner(container, global_stats_loader)
    reply_text = ""

    for _turn in range(MAX_TOOL_TURNS):
        response = client.models.generate_content(
            model=model_name,
            contents=contents,
            config=config,
        )

        candidate = response.candidates[0] if response.candidates else None
        if candidate is None or candidate.content is None:
            reply_text = (
                "I could not generate a response for that query. Please try rephrasing."
            )
            break

        # Append the model's response (including any function call parts)
        contents.append(candidate.content)

        function_calls = list(response.function_calls or [])
        if not function_calls:
            reply_text = (response.text or "").strip()
            break

        # Execute every requested internal tool and return results to Gemini
        response_parts: list[types.Part] = []
        for fn_call in function_calls:
            fn_name = fn_call.name or ""
            fn_args = dict(fn_call.args) if fn_call.args else {}
            tool_result = runner.dispatch(fn_name, fn_args)
            # Ensure JSON-serializable dict for Gemini FunctionResponse
            safe_result = json.loads(json.dumps(tool_result, default=str))
            response_parts.append(
                types.Part.from_function_response(
                    name=fn_name,
                    response={"result": safe_result},
                )
            )

        contents.append(types.Content(role="user", parts=response_parts))
    else:
        # Hit tool-call turn cap; ask model for a final synthesis without tools
        final_response = client.models.generate_content(
            model=model_name,
            contents=contents,
            config=types.GenerateContentConfig(
                system_instruction=SYSTEM_INSTRUCTION,
                temperature=0.2,
            ),
        )
        reply_text = (final_response.text or "").strip()

    if not reply_text:
        reply_text = "I ran the requested queries, but did not produce a text summary. Please ask a follow-up question."

    return {
        "reply": reply_text,
        "model": model_name,
        "tool_calls": runner.tool_logs,
        "graph_preview": runner.latest_graph_preview,
    }
