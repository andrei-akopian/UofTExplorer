"""Declarative, composable schedule filters and ranking metrics."""

from dataclasses import dataclass
import math
from typing import Any, Callable, Literal

from .scheduler import Schedule

EffectAction = Literal["filter", "rank"]
EffectOperator = Literal["gt", "gte", "lt", "lte", "eq", "ne", "in", "not_in"]
EffectValue = float | bool


@dataclass(frozen=True)
class ScheduleFacts:
    occupied: list[list[bool]]
    slots_per_hour: int
    slot_minutes: int
    assignment: dict[str, str]

    @classmethod
    def from_schedule(cls, schedule: Schedule) -> "ScheduleFacts":
        timeframe = schedule.timeframe
        occupied = [
            [False] * timeframe.SLOTS_PER_DAY
            for _ in range(5)
        ]
        assignment = {}
        for course, section in schedule.assignment.items():
            if section is None:
                continue
            assignment[course] = section.name
            for block in section.blocks:
                day_text, time_text = (
                    value.strip() for value in block.name.split("|")
                )
                hour_text, minute_text = time_text.split(":")
                slot = (
                    int(hour_text) * timeframe.SLOTS_PER_HOUR
                    + int(minute_text) // timeframe.SLOT_MINUTES
                )
                occupied[int(day_text)][slot] = True
        return cls(
            occupied,
            timeframe.SLOTS_PER_HOUR,
            timeframe.SLOT_MINUTES,
            assignment,
        )


MetricEvaluator = Callable[[ScheduleFacts, dict[str, Any]], EffectValue]


@dataclass(frozen=True)
class EffectMetric:
    id: str
    label: str
    description: str
    kind: Literal["number", "sections"]
    evaluator: MetricEvaluator
    supports_window: bool = False
    supports_break_length: bool = False

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "label": self.label,
            "description": self.description,
            "kind": self.kind,
            "supports_window": self.supports_window,
            "supports_break_length": self.supports_break_length,
        }


EFFECT_METRICS: dict[str, EffectMetric] = {}


def register_effect_metric(metric: EffectMetric) -> None:
    """Register a metric so the API and UI can share its metadata."""
    if metric.id in EFFECT_METRICS:
        raise ValueError(f"Schedule effect metric already registered: {metric.id}")
    EFFECT_METRICS[metric.id] = metric


def _window(
    facts: ScheduleFacts, rule: dict[str, Any]
) -> tuple[int, int]:
    slots_per_hour = facts.slots_per_hour
    return (
        rule["window_start"] * slots_per_hour,
        rule["window_end"] * slots_per_hour,
    )


def _max_free_run(
    occupied: list[bool], start: int, end: int
) -> int:
    longest = current = 0
    for slot in occupied[start:end]:
        if slot:
            current = 0
        else:
            current += 1
            longest = max(longest, current)
    return longest


def _lunch_break_days(
    facts: ScheduleFacts, rule: dict[str, Any]
) -> float:
    start, end = _window(facts, rule)
    required_slots = math.ceil(rule["break_minutes"] / facts.slot_minutes)
    return float(
        sum(
            _max_free_run(day, start, end) >= required_slots
            for day in facts.occupied
        )
    )


def _meal_break_windows(
    facts: ScheduleFacts, rule: dict[str, Any]
) -> float:
    required_slots = math.ceil(rule["break_minutes"] / facts.slot_minutes)
    windows = ((12, 15), (17, 20))
    return float(
        sum(
            _max_free_run(
                day,
                start_hour * facts.slots_per_hour,
                end_hour * facts.slots_per_hour,
            )
            >= required_slots
            for day in facts.occupied
            for start_hour, end_hour in windows
        )
    )


def _longest_break_hours(
    facts: ScheduleFacts, rule: dict[str, Any]
) -> float:
    start, end = _window(facts, rule)
    total = sum(_max_free_run(day, start, end) for day in facts.occupied)
    return total / len(facts.occupied) / facts.slots_per_hour


def _free_hours(facts: ScheduleFacts, rule: dict[str, Any]) -> float:
    start, end = _window(facts, rule)
    free_slots = 0
    for day in facts.occupied:
        active = [
            index for index in range(start, end) if day[index]
        ]
        if len(active) > 1:
            free_slots += sum(
                not day[index] for index in range(active[0], active[-1] + 1)
            )
    return free_slots / facts.slots_per_hour


def _gap_count(facts: ScheduleFacts, rule: dict[str, Any]) -> float:
    start, end = _window(facts, rule)
    count = 0
    for day in facts.occupied:
        active = [
            index for index in range(start, end) if day[index]
        ]
        if len(active) < 2:
            continue
        in_gap = False
        for slot in day[active[0] : active[-1] + 1]:
            if slot:
                in_gap = False
            elif not in_gap:
                count += 1
                in_gap = True
    return float(count)


def _break_chunks(facts: ScheduleFacts, rule: dict[str, Any]) -> float:
    start, end = _window(facts, rule)
    count = 0
    for day in facts.occupied:
        has_class = False
        in_break = False
        for is_occupied in day[start:end]:
            if is_occupied:
                has_class = True
                in_break = False
            elif has_class and not in_break:
                count += 1
                in_break = True
    return float(count)


def _class_days(facts: ScheduleFacts, _rule: dict[str, Any]) -> float:
    return float(sum(any(day) for day in facts.occupied))


def _first_class_hour(facts: ScheduleFacts, _rule: dict[str, Any]) -> float:
    starts = []
    for day in facts.occupied:
        first_class = next(
            (index for index, occupied in enumerate(day) if occupied), None
        )
        if first_class is not None:
            starts.append(first_class / facts.slots_per_hour)
    return sum(starts) / len(starts) if starts else 0.0


def _last_class_hour(facts: ScheduleFacts, _rule: dict[str, Any]) -> float:
    finishes = []
    for day in facts.occupied:
        last_class = next(
            (index for index in range(len(day) - 1, -1, -1) if day[index]),
            None,
        )
        if last_class is not None:
            finishes.append((last_class + 1) / facts.slots_per_hour)
    return sum(finishes) / len(finishes) if finishes else 0.0


def _section_assignment(
    facts: ScheduleFacts, rule: dict[str, Any]
) -> bool:
    return facts.assignment.get(rule["course"]) in rule["sections"]


def _compare(value: float, operator: str, target: float) -> bool:
    if operator == "gt":
        return value > target
    if operator == "gte":
        return value >= target
    if operator == "lt":
        return value < target
    if operator == "lte":
        return value <= target
    if operator == "eq":
        return value == target
    return value != target


register_effect_metric(
    EffectMetric(
        "meal_break_windows",
        "Meal-time windows with a long break",
        "Counts long breaks in the noon to 3 p.m. and 5 to 8 p.m. windows on each weekday.",
        "number",
        _meal_break_windows,
        supports_break_length=True,
    )
)
register_effect_metric(
    EffectMetric(
        "lunch_break_days",
        "Weekdays with a long break",
        "Counts weekdays with a free block of the chosen length in the selected time window.",
        "number",
        _lunch_break_days,
        supports_window=True,
        supports_break_length=True,
    )
)
register_effect_metric(
    EffectMetric(
        "longest_break_hours",
        "Average longest daily break",
        "Average length of the longest free block on each weekday in the selected window.",
        "number",
        _longest_break_hours,
        supports_window=True,
    )
)
register_effect_metric(
    EffectMetric(
        "free_hours",
        "Time between classes",
        "Total free time between the first and last class of each day in the selected window.",
        "number",
        _free_hours,
        supports_window=True,
    )
)
register_effect_metric(
    EffectMetric(
        "gap_count",
        "Separate gaps between classes",
        "Counts distinct free blocks between classes in the selected window.",
        "number",
        _gap_count,
        supports_window=True,
    )
)
register_effect_metric(
    EffectMetric(
        "break_chunks",
        "Free-time blocks after classes",
        "Counts free-time blocks that follow a class in the selected window, including the last block of the day.",
        "number",
        _break_chunks,
        supports_window=True,
    )
)
register_effect_metric(
    EffectMetric(
        "class_days",
        "Days with classes",
        "Counts weekdays that have at least one class.",
        "number",
        _class_days,
    )
)
register_effect_metric(
    EffectMetric(
        "first_class_hour",
        "Average first class time",
        "Average start time of the first class on each weekday with classes.",
        "number",
        _first_class_hour,
    )
)
register_effect_metric(
    EffectMetric(
        "last_class_hour",
        "Average last class end time",
        "Average end time of the last class on each weekday with classes.",
        "number",
        _last_class_hour,
    )
)
register_effect_metric(
    EffectMetric(
        "section_assignment",
        "Chosen section",
        "Checks whether a course component uses one of the selected sections.",
        "sections",
        _section_assignment,
    )
)


EFFECT_TEMPLATES = [
    {
        "id": "meal_breaks_every_weekday",
        "label": "Require meal-time breaks every weekday",
        "description": "Keep schedules with at least a one-hour break in both the noon to 3 p.m. and 5 to 8 p.m. windows each weekday.",
        "rules": [
            {
                "action": "filter",
                "metric": "meal_break_windows",
                "operator": "gte",
                "value": 10,
                "break_minutes": 60,
            }
        ],
    },
    {
        "id": "more_meal_breaks",
        "label": "Prefer more meal-time breaks",
        "description": "Rank schedules by the number of lunch and early-evening windows with a one-hour break.",
        "rules": [
            {
                "action": "rank",
                "metric": "meal_break_windows",
                "direction": "desc",
                "break_minutes": 60,
            }
        ],
    },
    {
        "id": "longer_daily_breaks",
        "label": "Prefer longer daily breaks",
        "description": "Rank schedules by average longest free block between 9 a.m. and 10 p.m.",
        "rules": [
            {
                "action": "rank",
                "metric": "longest_break_hours",
                "direction": "desc",
                "window_start": 9,
                "window_end": 22,
            }
        ],
    },
    {
        "id": "fewer_gaps",
        "label": "Prefer fewer gaps between classes",
        "description": "Rank schedules with fewer separate free blocks between classes first.",
        "rules": [
            {
                "action": "rank",
                "metric": "gap_count",
                "direction": "asc",
                "window_start": 9,
                "window_end": 22,
            }
        ],
    },
    {
        "id": "fewer_free_time_blocks",
        "label": "Prefer fewer daily free-time blocks",
        "description": "Rank schedules by fewer free-time blocks after classes, including the last block of the day.",
        "rules": [
            {
                "action": "rank",
                "metric": "break_chunks",
                "direction": "asc",
                "window_start": 9,
                "window_end": 22,
            }
        ],
    },
    {
        "id": "fewer_class_days",
        "label": "Prefer fewer days on campus",
        "description": "Rank schedules with classes on fewer weekdays first.",
        "rules": [
            {
                "action": "rank",
                "metric": "class_days",
                "direction": "asc",
            }
        ],
    },
]


def get_effect_catalog() -> dict[str, list[dict[str, Any]]]:
    return {
        "metrics": [metric.to_dict() for metric in EFFECT_METRICS.values()],
        "templates": EFFECT_TEMPLATES,
    }


def validate_effect_rules(
    effects: Any,
    query: dict[str, list[str | dict[str, Any]]],
) -> list[dict[str, Any]]:
    if not isinstance(effects, list) or len(effects) > 24:
        raise ValueError("Effects must be a list of at most 24 rules.")

    sections_by_course = {
        course: {
            section if isinstance(section, str) else section["code"]
            for section in sections
        }
        for course, sections in query.items()
    }
    validated = []
    numeric_operators = {"gt", "gte", "lt", "lte", "eq", "ne"}
    for index, effect in enumerate(effects, start=1):
        if not isinstance(effect, dict):
            raise ValueError(f"Effect {index} must be an object.")
        action = effect.get("action")
        metric_id = effect.get("metric")
        if action not in {"filter", "rank"}:
            raise ValueError(f"Effect {index} has an invalid action.")
        metric = EFFECT_METRICS.get(metric_id)
        if metric is None:
            raise ValueError(f"Effect {index} has an unknown metric.")

        rule: dict[str, Any] = {
            "action": action,
            "metric": metric_id,
            "direction": effect.get("direction", "asc"),
        }
        if rule["direction"] not in {"asc", "desc"}:
            raise ValueError(f"Effect {index} has an invalid rank direction.")

        if metric.kind == "sections":
            if action != "filter":
                raise ValueError(
                    f"Effect {index} can only filter by a chosen section."
                )
            course = effect.get("course")
            sections = effect.get("sections")
            operator = effect.get("operator")
            if (
                not isinstance(course, str)
                or course not in sections_by_course
                or not isinstance(sections, list)
                or not sections
                or len(sections) > 100
                or not all(
                    isinstance(section, str)
                    and section in sections_by_course[course]
                    for section in sections
                )
            ):
                raise ValueError(
                    f"Effect {index} needs a course and valid section choices."
                )
            if action == "filter" and operator not in {"in", "not_in"}:
                raise ValueError(f"Effect {index} has an invalid section condition.")
            rule.update(
                course=course,
                sections=list(dict.fromkeys(sections)),
                operator=operator if action == "filter" else "in",
            )
        else:
            if action == "filter":
                operator = effect.get("operator")
                value = effect.get("value")
                if operator not in numeric_operators:
                    raise ValueError(f"Effect {index} has an invalid comparison.")
                if (
                    isinstance(value, bool)
                    or not isinstance(value, (int, float))
                    or not math.isfinite(value)
                ):
                    raise ValueError(f"Effect {index} needs a numeric threshold.")
                rule.update(operator=operator, value=value)

        if metric.supports_window:
            window_start = effect.get(
                "window_start", 12 if metric_id == "lunch_break_days" else 9
            )
            window_end = effect.get(
                "window_end", 15 if metric_id == "lunch_break_days" else 22
            )
            if (
                isinstance(window_start, bool)
                or not isinstance(window_start, int)
                or isinstance(window_end, bool)
                or not isinstance(window_end, int)
                or not 0 <= window_start < window_end <= 24
            ):
                raise ValueError(f"Effect {index} has an invalid time window.")
            rule["window_start"] = window_start
            rule["window_end"] = window_end
        if metric.supports_break_length:
            break_minutes = effect.get("break_minutes", 60)
            if (
                isinstance(break_minutes, bool)
                or not isinstance(break_minutes, int)
                or not 10 <= break_minutes <= 720
                or break_minutes % 10
            ):
                raise ValueError(f"Effect {index} has an invalid break length.")
            rule["break_minutes"] = break_minutes
        validated.append(rule)
    return validated


def effect_matches(
    facts: ScheduleFacts, rule: dict[str, Any]
) -> bool:
    value = effect_value_from_facts(facts, rule)
    if rule["metric"] == "section_assignment":
        return value if rule["operator"] == "in" else not value
    return _compare(value, rule["operator"], rule["value"])


def effect_value_from_facts(
    facts: ScheduleFacts, rule: dict[str, Any]
) -> EffectValue:
    """Return the backend-computed metric value for one validated effect rule."""
    metric = EFFECT_METRICS[rule["metric"]]
    return metric.evaluator(facts, rule)


def filter_schedule(
    schedule: Schedule, rules: list[dict[str, Any]]
) -> bool:
    facts = ScheduleFacts.from_schedule(schedule)
    return all(effect_matches(facts, rule) for rule in rules)


def effect_score_from_facts(
    facts: ScheduleFacts, rule: dict[str, Any]
) -> float:
    metric = EFFECT_METRICS[rule["metric"]]
    value = metric.evaluator(facts, rule)
    score = float(value)
    return -score if rule["direction"] == "desc" else score

