# Scheduler

This package powers the Scheduler in UofTExplorer and keeps the original Flask
GUI and interactive CLI available as standalone tools.

In the UofTExplorer UI, schedule results can be grouped by components you
choose. Tutorial-like keys ending in `T`, `TUT`, or `TUTORIAL` are selected by
default; use the variant selector to compare alternate section times.

The schedule builder supports declarative filter and ranking effects. Engine
filters run while complete schedules are enumerated, and engine rankings are
applied before schedules are grouped. Browser-side effects can filter and
reorder the schedules returned by the current search without another API
request; they cannot recover schedules omitted by the result or safety limits.
Effects can be combined from templates or configured from metrics for lunch
breaks, free time and gaps, class days and times, and selected course sections.
The legacy CLI and `postprocess` API options remain available.
Engine-filter searches examine at most 100,000 complete candidate schedules
per request; the normal accepted-schedule limit is 10,000. The response marks
results as truncated if either limit stops the search.

The UI can search the local course catalog and fetch section times from TTB
only when an added course is not already in the saved cache. A single TTB
course response is normalized and saved for all its sessions for seven days;
an unknown/not-offered response is saved for one day. The cache defaults to
`scraper/data/ttb_schedule_cache` and can be placed on a persistent volume with
`SCHEDULER_TTB_CACHE_DIR`. No full-catalog scrape runs automatically.

Schedules currently cover one academic session at a time. Sample data and
editable JSON remain available under **Sample / JSON**. Courses with linked
lecture/tutorial requirements are offered as paired section choices so
incompatible combinations are not generated. The timetable continues to use
hourly slots when every meeting aligns to the hour, and falls back to
10-minute slots for off-hour times so conflicts remain accurate. Time labels
and grid lines are hourly; off-hour blocks retain their exact positions.
Schedule generation is capped at 10,000 combinations and the UI warns when
that cap is reached.

From the repository root, start the GUI with:

```bash
python -m schedule_builder.app
```

Then open the local URL printed by Flask. The GUI supports bundled course data
files and editable JSON input.

Start the interactive CLI with:

```bash
python -m schedule_builder
```

The CLI accepts `solve`, `show`, `query`, `pp`, and `load` commands. The default
course query is `schedule_builder/data/J26F.json`.

Section time strings use weekday letters (`M`, `T`, `W`, `H`, `F`) followed by
24-hour start/end times. For example, `MW0910` means 09:00–10:00 on Monday and
Wednesday.
