# Scheduler

This package powers the Scheduler in UofTExplorer and keeps the original Flask
GUI and interactive CLI available as standalone tools.

In the UofTExplorer UI, schedule results can be grouped by components you
choose. Tutorial-like course keys ending in `T` are selected by default; use
the variant selector to compare the alternate section times within each group.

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
