from pathlib import Path
import json

from flask import Flask, render_template, request

from . import main, pp_template


app = Flask(__name__)
DATA_DIR = Path(__file__).resolve().parent / "data"
DEFAULT_DATA_FILE = "J26F.json"


def get_data_files():
    return sorted(path.name for path in DATA_DIR.glob("*.json"))


def build_grid(schedule):
    days = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"]
    grid = [[[] for _ in range(15)] for _ in range(5)]

    for course, section in schedule.assignment.items():
        for block in section.blocks:
            day_index = int(block.name.split("|")[0].strip())
            hour = int(block.name.split("|")[1].strip())
            if 7 <= hour <= 21:
                grid[day_index][hour - 7].append(course)

    rows = []
    for hour in range(7, 22):
        rows.append({
            "hour": f"{hour:02d}:00",
            "cells": [grid[day][hour - 7] for day in range(5)],
        })

    return days, rows


@app.route("/")
@app.route("/solve", methods=["GET", "POST"])
def index():
    data_files = get_data_files()
    selected_file = request.form.get("data_file", DEFAULT_DATA_FILE)
    query_text = ""
    error = None
    schedules = []

    if request.method == "POST":
        source = request.form.get("query_source", "file")
        try:
            if source == "json":
                query = json.loads(request.form.get("query_json", "{}"))
            else:
                selected_file = request.form.get("data_file", DEFAULT_DATA_FILE)
                query_path = DATA_DIR / selected_file
                if not query_path.exists():
                    raise ValueError("Selected data file does not exist.")
                query = json.loads(query_path.read_text(encoding="utf-8"))

            if not isinstance(query, dict):
                raise ValueError("The course data must be a JSON object.")
            for course, sections in query.items():
                if not isinstance(course, str) or not isinstance(sections, list):
                    raise ValueError("Each course must map to a list of section strings.")

            chain_names = request.form.getlist("postprocess")
            chain = [pp_template.LOOKUP[name] for name in chain_names if name in pp_template.LOOKUP]

            main.QUERY = query
            main.POST_PROCESS_CHAIN = chain
            results = main.solve()

            limit = int(request.form.get("limit", "24"))
            limit = max(1, min(limit, 100))
            for result_index, (schedule, scores) in enumerate(results[:limit]):
                days, rows = build_grid(schedule)
                schedules.append({
                    "index": result_index + 1,
                    "assignment": list(schedule.assignment.items()),
                    "days": days,
                    "rows": rows,
                    "scores": scores,
                })

            query_text = json.dumps(query, indent=2)
        except Exception as exc:
            error = str(exc)
            if selected_file in data_files:
                try:
                    query_text = (DATA_DIR / selected_file).read_text(encoding="utf-8")
                except OSError:
                    pass
            if source == "json":
                query_text = request.form.get("query_json", "")
    else:
        default_path = DATA_DIR / (selected_file if selected_file in data_files else DEFAULT_DATA_FILE)
        if default_path.exists():
            query_text = default_path.read_text(encoding="utf-8")

    postprocess = []
    for name, entry in pp_template.LOOKUP.items():
        postprocess.append({
            "name": name,
            "label": entry[3],
        })

    return render_template(
        "index.html",
        data_files=data_files,
        selected_file=selected_file,
        query_text=query_text,
        postprocess=postprocess,
        schedules=schedules,
        error=error,
    )


if __name__ == "__main__":
    app.run(debug=True)
