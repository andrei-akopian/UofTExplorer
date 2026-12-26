"""Tests for the UofT Explorer AI Advisor tools and Flask endpoints."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from google.genai import types

from server.agent import _AgentToolRunner
from server.server import (
    COURSE_GRAPH_CONTAINER,
    app,
    get_global_statistics_from_file,
)


def test_agent_tool_runner_graph_and_path_explorer():
    runner = _AgentToolRunner(COURSE_GRAPH_CONTAINER, get_global_statistics_from_file)

    # Course details with shorthand code resolution
    details = runner.dispatch("get_course_details", {"course_code": "CSC148"})
    assert details["code"] == "CSC148H1"
    assert details["title"]
    assert runner.latest_graph_preview is not None
    assert runner.latest_graph_preview["open_in_graph_query"] == "CSC148H1"

    # Filter courses
    filtered = runner.dispatch(
        "filter_courses",
        {
            "breadth": "2",
            "cr_ncr_eligible": "eligible",
            "level": 200,
            "no_prereqs_only": True,
            "limit": 10,
        },
    )
    assert filtered["total_matches"] > 0
    assert len(filtered["courses"]) <= 10

    # Path Explorer SAT solver
    path = runner.dispatch(
        "find_optimal_path",
        {
            "desired_courses": ["CSC373H1"],
            "completed_courses": ["CSC108H1", "MAT135H1", "MAT136H1"],
        },
    )
    assert path["satisfiable"] is True
    assert len(path["additional_course_codes"]) > 0
    assert runner.latest_graph_preview is not None
    assert runner.latest_graph_preview["path_explorer_state"]["tool"] == "pathfind"
    assert runner.latest_graph_preview["graph_data"] is not None

    # Path Explorer unlocked courses
    unlocked = runner.dispatch(
        "find_unlocked_courses",
        {"completed_courses": ["CSC148H1", "CSC165H1"], "department": "CSC"},
    )
    assert unlocked["total_unlocked_matching_filter"] > 0
    assert runner.latest_graph_preview["path_explorer_state"]["tool"] == "postreqs"

    # Program query
    prog = runner.dispatch("get_program_info", {"program_code": "ASSPE1689"})
    assert prog["code"] == "ASSPE1689"
    assert prog["total_courses"] > 0


def test_agent_status_endpoint():
    client = app.test_client()
    resp = client.get("/api/agent/status")
    assert resp.status_code == 200
    data = resp.get_json()
    assert "configured" in data
    assert "model" in data


def test_agent_chat_endpoint_tool_roundtrip(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "test-fake-key")
    monkeypatch.setenv("GEMINI_MODEL", "gemini-3.5-flash-lite")

    # Simulate Gemini calling find_optimal_path then answering
    fn_call = SimpleNamespace(
        name="find_optimal_path",
        args={
            "desired_courses": ["CSC373H1"],
            "completed_courses": ["CSC108H1", "MAT135H1", "MAT136H1"],
        },
    )
    first_response = SimpleNamespace(
        candidates=[
            SimpleNamespace(
                content=types.Content(
                    role="model",
                    parts=[
                        types.Part.from_function_call(
                            name=fn_call.name, args=fn_call.args
                        )
                    ],
                )
            )
        ],
        function_calls=[fn_call],
        text="",
    )
    second_response = SimpleNamespace(
        candidates=[
            SimpleNamespace(
                content=types.Content(
                    role="model",
                    parts=[
                        types.Part.from_text(
                            text="To take `CSC373H1`, take `CSC265H1` and `STA237H1`."
                        )
                    ],
                )
            )
        ],
        function_calls=[],
        text="To take `CSC373H1`, take `CSC265H1` and `STA237H1`.",
    )

    mock_client = MagicMock()
    mock_client.models.generate_content.side_effect = [first_response, second_response]

    with patch("server.agent.genai.Client", return_value=mock_client):
        client = app.test_client()
        resp = client.post(
            "/api/agent/chat",
            json={
                "messages": [
                    {
                        "role": "user",
                        "content": "Shortest path to CSC373H1 from CSC108H1, MAT135H1, MAT136H1?",
                    }
                ]
            },
        )

    assert resp.status_code == 200
    payload = resp.get_json()
    assert "CSC373H1" in payload["reply"]
    assert payload["model"] == "gemini-3.5-flash-lite"
    assert len(payload["tool_calls"]) == 1
    assert payload["tool_calls"][0]["name"] == "find_optimal_path"
    assert payload["graph_preview"] is not None
    assert payload["graph_preview"]["path_explorer_state"]["tool"] == "pathfind"
    assert len(payload["graph_preview"]["graph_data"]["nodes"]) > 0
