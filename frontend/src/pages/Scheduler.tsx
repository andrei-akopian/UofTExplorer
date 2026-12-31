import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type ReactNode,
} from "react";

type SchedulerOptions = {
  data_files: Record<string, Record<string, string[]>>;
  postprocess: { name: string; label: string }[];
  effect_catalog: EffectCatalog;
};

type EffectAction = "filter" | "rank";
type EffectRule = {
  action: EffectAction;
  metric: string;
  direction?: "asc" | "desc";
  operator?: "gt" | "gte" | "lt" | "lte" | "eq" | "ne" | "in" | "not_in";
  value?: number;
  window_start?: number;
  window_end?: number;
  break_minutes?: number;
  course?: string;
  sections?: string[];
};
type EffectMetric = {
  id: string;
  label: string;
  description: string;
  kind: "number" | "sections";
  supports_window: boolean;
  supports_break_length: boolean;
};
type EffectTemplate = {
  id: string;
  label: string;
  description: string;
  rules: EffectRule[];
};
type EffectCatalog = {
  metrics: EffectMetric[];
  templates: EffectTemplate[];
};
const CUSTOM_EFFECT_TEMPLATES: EffectTemplate[] = [
  {
    id: "later_first_classes",
    label: "Prefer later first classes",
    description: "Rank schedules with a later average first class time first.",
    rules: [{ action: "rank", metric: "first_class_hour", direction: "desc" }],
  },
  {
    id: "earlier_last_classes",
    label: "Prefer earlier finishes",
    description: "Rank schedules with an earlier average last class end time first.",
    rules: [{ action: "rank", metric: "last_class_hour", direction: "asc" }],
  },
  {
    id: "less_time_between_classes",
    label: "Prefer less time between classes",
    description: "Rank schedules with fewer total free hours between classes first.",
    rules: [{
      action: "rank",
      metric: "free_hours",
      direction: "asc",
      window_start: 9,
      window_end: 22,
    }],
  },
];
type ScheduleResult = {
  index: number;
  engine_rank?: number;
  assignment: { course: string; section: string }[];
  scores: (number | string | boolean)[];
  filter_stats?: (number | string | boolean)[];
};

type SectionCells = Record<
  string,
  Record<string, { slot: number; day: number }[]>
>;

type ScheduleGroup = {
  index: number;
  common_assignment: { course: string; section: string }[];
  variants: ScheduleResult[];
};

type SolveResponse = {
  count: number;
  schedule_count: number;
  truncated: boolean;
  slot_minutes: number;
  groupable_courses: string[];
  ranking_rules: EffectRule[];
  engine_filter_rules?: EffectRule[];
  filter_rules?: EffectRule[];
  section_cells: SectionCells;
  groups: ScheduleGroup[];
};

type TimetableSession = { label: string; value: string };
type CourseSearchResult = { code: string; title: string };
type CourseSection = {
  code: string;
  meetings: { day: number; start: number; end: number }[];
  instructors: string[];
};
type CourseComponent = {
  key: string;
  teach_method: string;
  label: string;
  sections: CourseSection[];
};
type SelectedCourse = {
  code: string;
  title: string;
  description: string;
  session: string;
  components: CourseComponent[];
  tba_sections: number;
};

const SCHEDULER_STORAGE_KEY = "uoft-scheduler-state-v1";
type PersistedSchedulerState = {
  inputMode: "courses" | "json";
  selectedFile: string;
  queryText: string;
  selectedSession: string;
  selectedCourses: SelectedCourse[];
  groupableCourses: string[];
  engineEffects: EffectRule[];
  liveEffects: EffectRule[];
  limit: string;
  result: SolveResponse | null;
};
type SchedulerSaveSlot = {
  id: string;
  name: string;
  state: PersistedSchedulerState;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCourseKeys(queryText: string): string[] | null {
  try {
    const query: unknown = JSON.parse(queryText);
    if (isRecord(query)) {
      return Object.keys(query);
    }
  } catch {
    return null;
  }
  return null;
}

function getDefaultGroupableCourses(courseKeys: string[]): string[] {
  return courseKeys.filter((course) => /(?:T|TUT|TUTORIAL)$/i.test(course));
}

function readEffectSections(
  inputMode: "courses" | "json",
  queryText: string,
  selectedCourses: SelectedCourse[],
): Record<string, string[]> {
  if (inputMode === "courses") {
    return Object.fromEntries(
      selectedCourses.flatMap((course) =>
        course.components.map((component) => [
          component.key,
          component.sections.map((section) => section.code),
        ]),
      ),
    );
  }

  try {
    const query: unknown = JSON.parse(queryText);
    if (!isRecord(query)) {
      return {};
    }
    return Object.fromEntries(
      Object.entries(query).map(([course, sections]) => [
        course,
        Array.isArray(sections)
          ? sections.flatMap((section) =>
              typeof section === "string"
                ? [section]
                : isRecord(section) && typeof section.code === "string"
                  ? [section.code]
                  : [],
            )
          : [],
      ]),
    );
  } catch {
    return {};
  }
}

function keepValidSectionEffects(
  rules: EffectRule[],
  availableSections: Record<string, string[]>,
): EffectRule[] {
  return rules.filter((rule) => {
    if (rule.metric !== "section_assignment") return true;
    const sections = rule.sections;
    return Boolean(
      rule.course &&
      sections?.length &&
      sections.every((section) =>
        availableSections[rule.course ?? ""]?.includes(section),
      ),
    );
  });
}

function describeFilterRule(
  rule: EffectRule,
  metric: EffectMetric | undefined,
  courseLabels: Record<string, string>,
): string {
  if (rule.metric === "section_assignment") {
    const course = courseLabels[rule.course ?? ""] ?? rule.course ?? "Course component";
    const sections = (rule.sections ?? []).map((section) => section || "(no meeting)").join(", ");
    return `${course} ${rule.operator === "not_in" ? "excludes" : "uses only"}: ${sections}`;
  }
  const operators: Record<string, string> = {
    gt: ">", gte: "≥", lt: "<", lte: "≤", eq: "=", ne: "≠",
  };
  const qualifiers = [
    rule.window_start !== undefined && rule.window_end !== undefined
      ? `${rule.window_start}:00–${rule.window_end}:00`
      : "",
    rule.break_minutes !== undefined ? `${rule.break_minutes}-minute break` : "",
  ].filter(Boolean);
  return `${metric?.label ?? rule.metric} ${operators[rule.operator ?? "gte"] ?? "≥"} ${rule.value ?? 0}${qualifiers.length ? ` (${qualifiers.join("; ")})` : ""}`;
}

function EffectEditor({
  title,
  description,
  rules,
  onChange,
  catalog,
  availableSections,
  compact = false,
}: {
  title: string;
  description: string;
  rules: EffectRule[];
  onChange: (rules: EffectRule[]) => void;
  catalog: EffectCatalog;
  availableSections: Record<string, string[]>;
  compact?: boolean;
}) {
  const idPrefix = title.toLowerCase().replace(/\s+/g, "-");
  const templates = [
    ...catalog.templates,
    ...CUSTOM_EFFECT_TEMPLATES.filter(
      (template) => !catalog.templates.some((item) => item.id === template.id),
    ),
  ];
  const metricFor = (rule: EffectRule) =>
    catalog.metrics.find((metric) => metric.id === rule.metric) ??
    catalog.metrics[0];
  const appendTemplate = (templateId: string) => {
    const template = templates.find((item) => item.id === templateId);
    if (template) {
      onChange([...rules, ...template.rules].slice(0, 24));
    }
  };
  const hasSelectableSections = Object.values(availableSections).some(
    (sections) => sections.length > 0,
  );
  const updateRule = (index: number, patch: Partial<EffectRule>) => {
    onChange(
      rules.map((rule, ruleIndex) =>
        ruleIndex === index ? { ...rule, ...patch } : rule,
      ),
    );
  };

  return (
    <fieldset
      aria-label={compact ? title : undefined}
      className={`mb-5 pt-4 ${compact ? "" : "border-border-panel border-t"}`}
    >
      {compact ? (
        <p className="text-text-muted mb-2 text-xs">{description}</p>
      ) : (
        <legend className="mb-2 flex items-center gap-2 text-sm font-semibold">
          {title}
          <InfoTip label={`About ${title.toLowerCase()}`}>
            {description}
          </InfoTip>
        </legend>
      )}
      <label className="sr-only" htmlFor={`${idPrefix}-template`}>
        Add a preference template
      </label>
      <select
        id={`${idPrefix}-template`}
        value=""
        onChange={(event) => appendTemplate(event.currentTarget.value)}
        disabled={rules.length >= 24}
        className="bg-input-bg border-input-border text-text-body mb-2 w-full rounded-md border px-2 py-1.5 text-xs"
      >
        <option value="">Add a preference template…</option>
        {templates.map((template) => (
          <option key={template.id} value={template.id} title={template.description}>
            {template.label}
          </option>
        ))}
      </select>

      <div className="space-y-3">
        {rules.map((rule, index) => {
          const metric = metricFor(rule);
          const courses = Object.keys(availableSections);
          const currentCourse =
            rule.course && availableSections[rule.course]
              ? rule.course
              : (courses[0] ?? "");
          const sections = availableSections[currentCourse] ?? [];
          return (
            <article
              key={index}
              className="border-border-panel bg-surface-1 rounded-md border p-2"
            >
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="text-text-muted text-xs">
                  Preference {index + 1}
                </span>
                <button
                  type="button"
                  onClick={() =>
                    onChange(
                      rules.filter((_, ruleIndex) => ruleIndex !== index),
                    )
                  }
                  className="text-link focus-visible:outline-primary rounded px-1 text-xs underline focus-visible:outline focus-visible:outline-2"
                  aria-label={`Remove preference ${index + 1}`}
                >
                  Remove
                </button>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <label className="text-text-muted col-span-2 text-xs">
                  Measure
                  <select
                    value={metric.id}
                    onChange={(event) => {
                      const nextMetric = catalog.metrics.find(
                        (item) => item.id === event.currentTarget.value,
                      );
                      if (!nextMetric) return;
                      updateRule(index, {
                        metric: nextMetric.id,
                        action:
                          nextMetric.kind === "sections"
                            ? "filter"
                            : rule.action,
                        course:
                          nextMetric.kind === "sections"
                            ? currentCourse
                            : undefined,
                        sections:
                          nextMetric.kind === "sections"
                            ? (availableSections[currentCourse]?.slice(0, 1) ??
                              [])
                            : undefined,
                        operator:
                          nextMetric.kind === "sections"
                            ? "in"
                            : rule.operator &&
                                ["gt", "gte", "lt", "lte", "eq", "ne"].includes(
                                  rule.operator,
                                )
                              ? rule.operator
                              : "gte",
                        value: nextMetric.kind === "number" ? 1 : undefined,
                        direction: rule.direction ?? "asc",
                        window_start: nextMetric.supports_window
                          ? nextMetric.id === "lunch_break_days"
                            ? 12
                            : 9
                          : undefined,
                        window_end: nextMetric.supports_window
                          ? nextMetric.id === "lunch_break_days"
                            ? 15
                            : 22
                          : undefined,
                        break_minutes: nextMetric.supports_break_length
                          ? 60
                          : undefined,
                      });
                    }}
                    className="bg-input-bg border-input-border text-text-body mt-1 w-full rounded border px-2 py-1.5"
                  >
                    {catalog.metrics.map((item) => (
                      <option
                        key={item.id}
                        value={item.id}
                        disabled={
                          item.kind === "sections" && !hasSelectableSections
                        }
                      >
                        {item.label}
                      </option>
                    ))}
                  </select>
                  <span className="mt-1 block">{metric.description}</span>
                </label>
                {metric.kind === "number" && (
                  <>
                    <label className="text-text-muted text-xs">
                      Do
                      <select
                        value={rule.action}
                        onChange={(event) =>
                          updateRule(index, {
                            action: event.currentTarget.value as EffectAction,
                          })
                        }
                        className="bg-input-bg border-input-border text-text-body mt-1 w-full rounded border px-2 py-1.5"
                      >
                        <option value="filter">Keep schedules where</option>
                        <option value="rank">Rank by</option>
                      </select>
                    </label>
                    {rule.action === "filter" ? (
                      <label className="text-text-muted text-xs">
                        Condition
                        <select
                          value={rule.operator ?? "gte"}
                          onChange={(event) =>
                            updateRule(index, {
                              operator: event.currentTarget
                                .value as EffectRule["operator"],
                            })
                          }
                          className="bg-input-bg border-input-border text-text-body mt-1 w-full rounded border px-2 py-1.5"
                        >
                          <option value="gte">at least</option>
                          <option value="gt">more than</option>
                          <option value="lte">at most</option>
                          <option value="lt">less than</option>
                          <option value="eq">exactly</option>
                          <option value="ne">not exactly</option>
                        </select>
                      </label>
                    ) : (
                      <label className="text-text-muted text-xs">
                        Order
                        <select
                          value={rule.direction ?? "asc"}
                          onChange={(event) =>
                            updateRule(index, {
                              direction: event.currentTarget.value as
                                "asc" | "desc",
                            })
                          }
                          className="bg-input-bg border-input-border text-text-body mt-1 w-full rounded border px-2 py-1.5"
                        >
                          <option value="asc">Lower first</option>
                          <option value="desc">Higher first</option>
                        </select>
                      </label>
                    )}
                    {rule.action === "filter" && (
                      <label className="text-text-muted col-span-2 text-xs">
                        Amount
                        <input
                          type="number"
                          min="0"
                          step="any"
                          value={rule.value ?? 1}
                          onChange={(event) =>
                            updateRule(index, {
                              value: Number(event.currentTarget.value),
                            })
                          }
                          className="bg-input-bg border-input-border text-text-body mt-1 w-full rounded border px-2 py-1.5"
                        />
                      </label>
                    )}
                  </>
                )}
                {metric.kind === "sections" && (
                  <>
                    <label className="text-text-muted col-span-2 text-xs">
                      Course component
                      <select
                        value={currentCourse}
                        onChange={(event) => {
                          const course = event.currentTarget.value;
                          updateRule(index, {
                            course,
                            sections:
                              availableSections[course]?.slice(0, 1) ?? [],
                          });
                        }}
                        className="bg-input-bg border-input-border text-text-body mt-1 w-full rounded border px-2 py-1.5"
                      >
                        {courses.map((course) => (
                          <option key={course} value={course}>
                            {course}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="text-text-muted col-span-2 text-xs">
                      {rule.operator === "not_in"
                        ? "Sections to exclude"
                        : "Keep sections"}
                      <span className="mt-1 block text-[11px]">
                        Hold Ctrl (Windows/Linux) or Command (Mac) to choose multiple sections.
                      </span>
                      <select
                        multiple
                        size={Math.min(Math.max(sections.length, 2), 5)}
                        value={(rule.sections ?? []).filter((section) =>
                          sections.includes(section),
                        )}
                        onChange={(event) =>
                          updateRule(index, {
                            sections: Array.from(
                              event.currentTarget.selectedOptions,
                              (option) => option.value,
                            ),
                          })
                        }
                        className="bg-input-bg border-input-border text-text-body mt-1 w-full rounded border px-2 py-1.5"
                      >
                        {sections.map((section) => (
                          <option key={section} value={section}>
                            {section || "(no meeting)"}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="text-text-muted col-span-2 flex items-center gap-2 text-xs">
                      <input
                        type="checkbox"
                        checked={rule.operator === "not_in"}
                        onChange={(event) =>
                          updateRule(index, {
                            operator: event.currentTarget.checked
                              ? "not_in"
                              : "in",
                          })
                        }
                      />
                      Exclude these sections instead
                    </label>
                  </>
                )}
                {metric.supports_window && (
                  <>
                    <label className="text-text-muted text-xs">
                      From (hour)
                      <input
                        type="number"
                        min="0"
                        max="23"
                        step="1"
                        value={rule.window_start ?? 9}
                        onChange={(event) =>
                          updateRule(index, {
                            window_start: Number(event.currentTarget.value),
                          })
                        }
                        className="bg-input-bg border-input-border text-text-body mt-1 w-full rounded border px-2 py-1.5"
                      />
                    </label>
                    <label className="text-text-muted text-xs">
                      Until (hour)
                      <input
                        type="number"
                        min="1"
                        max="24"
                        step="1"
                        value={rule.window_end ?? 22}
                        onChange={(event) =>
                          updateRule(index, {
                            window_end: Number(event.currentTarget.value),
                          })
                        }
                        className="bg-input-bg border-input-border text-text-body mt-1 w-full rounded border px-2 py-1.5"
                      />
                    </label>
                  </>
                )}
                {metric.supports_break_length && (
                  <label className="text-text-muted col-span-2 text-xs">
                    Minimum break (minutes)
                    <input
                      type="number"
                      min="10"
                      max="720"
                      step="10"
                      value={rule.break_minutes ?? 60}
                      onChange={(event) =>
                        updateRule(index, {
                          break_minutes: Number(event.currentTarget.value),
                        })
                      }
                      className="bg-input-bg border-input-border text-text-body mt-1 w-full rounded border px-2 py-1.5"
                    />
                  </label>
                )}
              </div>
            </article>
          );
        })}
      </div>
      <button
        type="button"
        disabled={rules.length >= 24 || catalog.metrics.length === 0}
        onClick={() => {
          const metric =
            catalog.metrics.find((item) => item.id === "class_days") ??
            catalog.metrics[0];
          onChange([
            ...rules,
            {
              action: "rank",
              metric: metric.id,
              direction: "asc",
              operator: "gte",
              value: 1,
              window_start: metric.supports_window ? 9 : undefined,
              window_end: metric.supports_window ? 22 : undefined,
              break_minutes: metric.supports_break_length ? 60 : undefined,
            },
          ]);
        }}
        className="text-link focus-visible:outline-primary mt-2 rounded text-xs font-semibold underline focus-visible:outline focus-visible:outline-2 disabled:opacity-50"
      >
        Add a custom preference
      </button>
    </fieldset>
  );
}

function DisclosureChevron({ open = false }: { open?: boolean } = {}) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 20 20"
      fill="none"
      className={`text-text-muted size-4 shrink-0 transition-transform ${
        open ? "rotate-180" : "group-open:rotate-180"
      }`}
    >
      <path
        d="m5 7.5 5 5 5-5"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.5"
      />
    </svg>
  );
}

function getCourseHues(courseKeys: string[]): Record<string, number> {
  return Object.fromEntries(
    [...new Set(courseKeys)]
      .sort()
      .map((course, index) => [course, (index * 137.508) % 360]),
  );
}

function getCourseStyle(
  course: string,
  courseHues: Record<string, number>,
): CSSProperties {
  return {
    "--scheduler-course-hue": `${courseHues[course] ?? 0}deg`,
  } as CSSProperties;
}

function InfoTip({
  label,
  children,
  align = "left",
}: {
  label: string;
  children: ReactNode;
  align?: "left" | "right";
}) {
  return (
    <details className="close-on-outclick relative inline-flex align-middle">
      <summary
        aria-label={label}
        title={label}
        className="border-input-border bg-panel-bg text-text-muted hover:text-primary focus-visible:outline-primary flex h-6 w-6 cursor-help list-none items-center justify-center rounded-full border text-xs font-semibold transition-colors focus-visible:outline focus-visible:outline-2 [&::-webkit-details-marker]:hidden"
      >
        <span aria-hidden="true">?</span>
      </summary>
      <div
        className={`border-border-panel bg-panel-bg text-text-secondary shadow-dropdown absolute top-full z-50 mt-2 max-h-64 w-64 max-w-[calc(100vw-2rem)] overflow-y-auto rounded-lg border p-3 text-left text-xs leading-relaxed ${
          align === "right" ? "right-0" : "left-0"
        }`}
      >
        {children}
      </div>
    </details>
  );
}

type FocusedSections = Record<string, string>;
type FocusChange = (
  groupIndex: number,
  course: string,
  section: string | null,
) => void;
type FocusVariantChange = (
  groupIndex: number,
  sections: FocusedSections,
) => void;
type GhostChoice = { course: string; section: string };

const ANY_SECTION = "__any_section__";
const EMPTY_SECTION = "__empty_section__";
const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"];
const TARGET_TIMETABLE_HEIGHT = 480;
const MIN_HOURLY_ROW_HEIGHT = 24;
const MAX_HOURLY_ROW_HEIGHT = 56;
const MIN_TEN_MINUTE_ROW_HEIGHT = 8;
const MAX_TEN_MINUTE_ROW_HEIGHT = 16;

function getScheduleRows(
  variants: ScheduleResult[],
  representative: ScheduleResult,
  sectionCells: SectionCells,
  slotMinutes: number,
): {
  slot: number;
  time: string;
  hourTick: boolean;
  cells: string[][];
  starts: string[][];
  ends: string[][];
}[] {
  const slotsPerHour = 60 / slotMinutes;
  const slotsPerDay = 24 * slotsPerHour;
  let firstOccupiedSlot = slotsPerDay;
  let lastOccupiedSlot = -1;
  variants.forEach((variant) => {
    variant.assignment.forEach(({ course, section }) => {
      sectionCells[course]?.[section]?.forEach(({ slot }) => {
        firstOccupiedSlot = Math.min(firstOccupiedSlot, slot);
        lastOccupiedSlot = Math.max(lastOccupiedSlot, slot);
      });
    });
  });

  const hasOccupiedSlots = lastOccupiedSlot >= 0;
  const firstSlot = Math.min(
    hasOccupiedSlots
      ? Math.max(0, firstOccupiedSlot - slotsPerHour)
      : 7 * slotsPerHour,
    7 * slotsPerHour,
  );
  const lastSlot = Math.max(
    hasOccupiedSlots
      ? Math.min(slotsPerDay - 1, lastOccupiedSlot + slotsPerHour)
      : 22 * slotsPerHour - 1,
    22 * slotsPerHour - 1,
  );
  const rows = [];
  for (let slot = firstSlot; slot <= lastSlot; slot += 1) {
    const cells = Array.from({ length: DAYS.length }, () => [] as string[]);
    const starts = Array.from({ length: DAYS.length }, () => [] as string[]);
    const ends = Array.from({ length: DAYS.length }, () => [] as string[]);
    representative.assignment.forEach(({ course, section }) => {
      const positions = sectionCells[course]?.[section] ?? [];
      positions.forEach((position) => {
        if (position.slot === slot && !cells[position.day].includes(course)) {
          cells[position.day].push(course);
        }
        if (
          position.slot === slot &&
          !positions.some(
            (previous) =>
              previous.day === position.day && previous.slot === slot - 1,
          ) &&
          !starts[position.day].includes(course)
        ) {
          starts[position.day].push(course);
        }
        if (
          position.slot === slot &&
          !positions.some(
            (next) => next.day === position.day && next.slot === slot + 1,
          ) &&
          !ends[position.day].includes(course)
        ) {
          ends[position.day].push(course);
        }
      });
    });
    const minutes = slot * slotMinutes;
    rows.push({
      slot,
      time: `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(
        minutes % 60,
      ).padStart(2, "0")}`,
      hourTick: slot % slotsPerHour === 0,
      cells,
      starts,
      ends,
    });
  }
  return rows;
}

function isSectionStart(
  sectionCells: SectionCells,
  course: string,
  section: string,
  slot: number,
  day: number,
): boolean {
  const positions = sectionCells[course]?.[section] ?? [];
  return (
    positions.some(
      (position) => position.slot === slot && position.day === day,
    ) &&
    !positions.some(
      (position) => position.slot === slot - 1 && position.day === day,
    )
  );
}

function isSectionEnd(
  sectionCells: SectionCells,
  course: string,
  section: string,
  slot: number,
  day: number,
): boolean {
  const positions = sectionCells[course]?.[section] ?? [];
  return (
    positions.some(
      (position) => position.slot === slot && position.day === day,
    ) &&
    !positions.some(
      (position) => position.slot === slot + 1 && position.day === day,
    )
  );
}

type ClientScheduleFacts = {
  occupied: boolean[][];
  assignment: Record<string, string>;
  slotsPerHour: number;
  slotMinutes: number;
};

function createScheduleFacts(
  schedule: ScheduleResult,
  sectionCells: SectionCells,
  slotMinutes: number,
): ClientScheduleFacts {
  const slotsPerHour = 60 / slotMinutes;
  const occupied = Array.from({ length: DAYS.length }, () =>
    Array.from({ length: 24 * slotsPerHour }, () => false),
  );
  const assignment: Record<string, string> = {};
  schedule.assignment.forEach(({ course, section }) => {
    assignment[course] = section;
    (sectionCells[course]?.[section] ?? []).forEach(({ slot, day }) => {
      if (occupied[day]?.[slot] !== undefined) {
        occupied[day][slot] = true;
      }
    });
  });
  return { occupied, assignment, slotsPerHour, slotMinutes };
}

function maximumFreeRun(day: boolean[], start: number, end: number): number {
  let longest = 0;
  let current = 0;
  day.slice(start, end).forEach((isOccupied) => {
    current = isOccupied ? 0 : current + 1;
    longest = Math.max(longest, current);
  });
  return longest;
}

function getLiveMetricValue(
  facts: ClientScheduleFacts,
  rule: EffectRule,
): number | boolean {
  if (rule.metric === "section_assignment") {
    return (rule.sections ?? []).includes(
      facts.assignment[rule.course ?? ""] ?? "",
    );
  }
  if (rule.metric === "class_days") {
    return facts.occupied.filter((day) => day.some(Boolean)).length;
  }
  if (rule.metric === "meal_break_windows") {
    const requiredSlots = Math.ceil(
      (rule.break_minutes ?? 60) / facts.slotMinutes,
    );
    return facts.occupied.reduce((total, day) => {
      return (
        total +
        [
          [12, 15],
          [17, 20],
        ].filter(
          ([startHour, endHour]) =>
            maximumFreeRun(
              day,
              startHour * facts.slotsPerHour,
              endHour * facts.slotsPerHour,
            ) >= requiredSlots,
        ).length
      );
    }, 0);
  }
  if (rule.metric === "first_class_hour" || rule.metric === "last_class_hour") {
    const times = facts.occupied.flatMap((day) => {
      const first = day.findIndex(Boolean);
      if (first < 0) return [];
      let last = day.length - 1;
      while (!day[last]) last -= 1;
      return [
        (rule.metric === "first_class_hour" ? first : last + 1) /
          facts.slotsPerHour,
      ];
    });
    return times.length
      ? times.reduce((total, time) => total + time, 0) / times.length
      : 0;
  }

  const startHour =
    rule.window_start ?? (rule.metric === "lunch_break_days" ? 12 : 9);
  const endHour =
    rule.window_end ?? (rule.metric === "lunch_break_days" ? 15 : 22);
  const start = startHour * facts.slotsPerHour;
  const end = endHour * facts.slotsPerHour;
  if (rule.metric === "lunch_break_days") {
    const requiredSlots = Math.ceil(
      (rule.break_minutes ?? 60) / facts.slotMinutes,
    );
    return facts.occupied.filter(
      (day) => maximumFreeRun(day, start, end) >= requiredSlots,
    ).length;
  }
  if (rule.metric === "longest_break_hours") {
    return (
      facts.occupied.reduce(
        (total, day) => total + maximumFreeRun(day, start, end),
        0,
      ) /
      facts.occupied.length /
      facts.slotsPerHour
    );
  }

  let total = 0;
  let gaps = 0;
  facts.occupied.forEach((day) => {
    if (rule.metric === "break_chunks") {
      let hasClass = false;
      let inBreak = false;
      for (let slot = start; slot < end; slot += 1) {
        if (day[slot]) {
          hasClass = true;
          inBreak = false;
        } else if (hasClass && !inBreak) {
          gaps += 1;
          inBreak = true;
        }
      }
      return;
    }
    const active: number[] = [];
    for (let slot = start; slot < end; slot += 1) {
      if (day[slot]) active.push(slot);
    }
    if (active.length < 2) return;
    if (rule.metric === "free_hours") {
      for (let slot = active[0]; slot <= active[active.length - 1]; slot += 1) {
        if (!day[slot]) total += 1;
      }
      return;
    }
    let inGap = false;
    for (let slot = active[0]; slot <= active[active.length - 1]; slot += 1) {
      if (day[slot]) {
        inGap = false;
      } else if (!inGap) {
        gaps += 1;
        inGap = true;
      }
    }
  });
  return rule.metric === "free_hours" ? total / facts.slotsPerHour : gaps;
}

function liveRuleMatches(
  facts: ClientScheduleFacts,
  rule: EffectRule,
): boolean {
  const value = getLiveMetricValue(facts, rule);
  if (rule.metric === "section_assignment") {
    return rule.operator === "not_in" ? !value : Boolean(value);
  }
  const numericValue = Number(value);
  const target = rule.value ?? 0;
  switch (rule.operator ?? "gte") {
    case "gt":
      return numericValue > target;
    case "gte":
      return numericValue >= target;
    case "lt":
      return numericValue < target;
    case "lte":
      return numericValue <= target;
    case "eq":
      return numericValue === target;
    case "ne":
      return numericValue !== target;
    default:
      return true;
  }
}

function compareLiveRank(
  left: ClientScheduleFacts,
  right: ClientScheduleFacts,
  rules: EffectRule[],
): number {
  for (const rule of rules) {
    const leftValue = Number(getLiveMetricValue(left, rule));
    const rightValue = Number(getLiveMetricValue(right, rule));
    if (leftValue !== rightValue) {
      const order = rule.direction === "desc" ? -1 : 1;
      return (leftValue - rightValue) * order;
    }
  }
  return 0;
}

function VariantInspectionDialog({
  groupIndex,
  variants,
  courseHues,
  courseLabels,
  sectionCells,
  slotMinutes,
  groupableCourses,
  focusedVariantIndex,
  rankingRules,
  engineFilterRules,
  metrics,
  liveRanked,
  onFocusVariant,
  onClose,
}: {
  groupIndex: number;
  variants: ScheduleResult[];
  courseHues: Record<string, number>;
  courseLabels: Record<string, string>;
  sectionCells: SectionCells;
  slotMinutes: number;
  groupableCourses: string[];
  focusedVariantIndex: number | null;
  rankingRules: EffectRule[];
  engineFilterRules: EffectRule[];
  metrics: EffectMetric[];
  liveRanked: boolean;
  onFocusVariant: (variant: ScheduleResult) => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [page, setPage] = useState(0);
  const [expandedPreviews, setExpandedPreviews] = useState<Set<number>>(
    () => new Set(),
  );
  const pageSize = 25;
  const metricById = new Map(metrics.map((metric) => [metric.id, metric]));
  const orderedVariants =
    rankingRules.length > 0
      ? [...variants].sort(
          (left, right) =>
            (left.engine_rank ?? left.index) - (right.engine_rank ?? right.index),
        )
      : variants;
  const pageCount = Math.max(1, Math.ceil(orderedVariants.length / pageSize));
  const currentPage = Math.min(page, pageCount - 1);
  const pageVariants = orderedVariants.slice(
    currentPage * pageSize,
    (currentPage + 1) * pageSize,
  );
  const togglePreview = (variantIndex: number) => {
    setExpandedPreviews((current) => {
      const next = new Set(current);
      if (next.has(variantIndex)) {
        next.delete(variantIndex);
      } else {
        next.add(variantIndex);
      }
      return next;
    });
  };

  useEffect(() => {
    dialogRef.current?.showModal();
  }, []);

  return (
    <dialog
      ref={dialogRef}
      onClose={onClose}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          dialogRef.current?.close();
        }
      }}
      className="bg-surface-1 text-text-body border-border-panel max-h-[90dvh] w-[min(96vw,80rem)] max-w-none overflow-hidden rounded-xl border p-0 shadow-2xl backdrop:bg-black/50"
    >
      <div className="flex max-h-[90dvh] flex-col">
        <header className="border-border-panel flex items-start justify-between gap-4 border-b p-4">
          <div>
            <h2 className="text-lg font-semibold">
              Possibilities for schedule option {groupIndex}
            </h2>
            <p className="text-text-muted mt-1 text-sm">
              {variants.length} possibilities are shown; current live filters
              apply, but section choices do not hide alternatives here.
            </p>
          </div>
          <button
            type="button"
            onClick={() => dialogRef.current?.close()}
            aria-label="Close possibilities"
            className="border-input-border hover:bg-surface-1 focus-visible:outline-primary rounded border px-2 py-1 text-sm focus-visible:outline focus-visible:outline-2"
          >
            Close
          </button>
        </header>
        {rankingRules.length > 0 ? (
          <p className="text-text-muted px-4 pt-3 text-xs">
            Scores show the actual metric values; each column indicates whether
            higher or lower is preferred. Rows are in engine ranking order.
          </p>
        ) : (
          <p className="text-text-muted px-4 pt-3 text-xs">
            No engine ranking preferences were active when these schedules were
            built.
            {liveRanked ? " Rows follow the current live ranking." : ""}
          </p>
        )}
        <section className="border-border-panel mx-4 mt-3 rounded-lg border bg-panel-bg/95 p-3 text-xs">
          <h3 className="font-semibold">Engine filters used to generate these schedules</h3>
          {engineFilterRules.length > 0 ? (
            <ul className="text-text-secondary mt-1 list-inside list-disc space-y-0.5">
              {engineFilterRules.map((rule, index) => (
                <li key={`${rule.metric}-${index}`}>
                  {describeFilterRule(rule, metricById.get(rule.metric), courseLabels)}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-text-muted mt-1">No engine filters were applied.</p>
          )}
        </section>
        <div className="overflow-auto p-4">
          <table className="w-full min-w-[40rem] border-collapse text-left text-sm">
            <thead className="bg-surface-1">
              <tr>
                <th className="border-border-panel sticky top-0 border-b px-3 py-2">
                  {rankingRules.length > 0
                    ? "Engine rank"
                    : liveRanked
                      ? "Live order"
                      : "Possibility"}
                </th>
                <th className="border-border-panel sticky top-0 border-b px-3 py-2">
                  Schedule
                </th>
                <th className="border-border-panel sticky top-0 border-b px-3 py-2">
                  Section details
                </th>
                {rankingRules.map((rule, ruleIndex) => {
                  const metric = metricById.get(rule.metric);
                  const qualifiers = [
                    rule.window_start !== undefined &&
                    rule.window_end !== undefined
                      ? `${rule.window_start}:00–${rule.window_end}:00`
                      : "",
                    rule.break_minutes !== undefined
                      ? `${rule.break_minutes}-minute break`
                      : "",
                  ].filter(Boolean);
                  const label = [
                    metric?.label ?? rule.metric,
                    ...qualifiers,
                  ].join(" · ");
                  return (
                    <th
                      key={`${rule.metric}-${ruleIndex}`}
                      title={metric?.description}
                      className="border-border-panel sticky top-0 border-b px-3 py-2"
                    >
                      {label}
                      <span className="text-text-muted mt-0.5 block text-[11px] font-normal">
                        {rule.direction === "desc"
                          ? "Higher is better"
                          : "Lower is better"}
                      </span>
                    </th>
                  );
                })}
                {engineFilterRules.map((rule, ruleIndex) => {
                  const metric = metricById.get(rule.metric);
                  return (
                    <th
                      key={`filter-${rule.metric}-${ruleIndex}`}
                      title={metric?.description}
                      className="border-border-panel sticky top-0 border-b px-3 py-2"
                    >
                      {metric?.label ?? rule.metric}
                      <span className="text-text-muted mt-0.5 block text-[11px] font-normal">
                        Filter value
                      </span>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {pageVariants.map((variant, pageIndex) => {
                const previewExpanded = expandedPreviews.has(variant.index);
                return (
                  <Fragment key={variant.index}>
                    <tr className="even:bg-surface-1/60 align-top">
                      <th className="border-border-panel border-b px-3 py-2 font-medium">
                        {rankingRules.length > 0
                          ? `#${variant.engine_rank ?? variant.index}`
                          : liveRanked
                            ? `#${currentPage * pageSize + pageIndex + 1}`
                            : `Possibility ${variant.index}`}
                      </th>
                      <td className="border-border-panel border-b px-3 py-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            aria-expanded={previewExpanded}
                            aria-controls={`schedule-preview-${groupIndex}-${variant.index}`}
                            onClick={() => togglePreview(variant.index)}
                            className="border-input-border bg-panel-bg hover:bg-surface-1 focus-visible:outline-primary inline-flex items-center gap-1.5 rounded border px-2.5 py-1.5 text-xs font-semibold focus-visible:outline focus-visible:outline-2"
                          >
                            <DisclosureChevron open={previewExpanded} />
                            {previewExpanded ? "Hide preview" : "Preview"}
                          </button>
                          <button
                            type="button"
                            disabled={groupableCourses.length === 0}
                            aria-pressed={focusedVariantIndex === variant.index}
                            aria-label={`Focus schedule possibility ${variant.index}`}
                            onClick={() => onFocusVariant(variant)}
                            className={`focus-visible:outline-primary inline-flex items-center rounded border px-2.5 py-1.5 text-xs font-semibold focus-visible:outline focus-visible:outline-2 disabled:opacity-50 ${
                              focusedVariantIndex === variant.index
                                ? "border-primary bg-primary text-white"
                                : "border-primary text-primary hover:bg-primary/10"
                            }`}
                          >
                            {focusedVariantIndex === variant.index
                              ? "Selected"
                              : "Select"}
                          </button>
                        </div>
                      </td>
                      <td className="border-border-panel border-b px-3 py-2">
                        <details className="group">
                          <summary className="text-text-muted flex cursor-pointer list-none items-center gap-1 text-xs font-medium [&::-webkit-details-marker]:hidden">
                            <DisclosureChevron />
                            {variant.assignment.length} sections
                          </summary>
                          <div className="mt-2 flex flex-wrap gap-1.5">
                            {variant.assignment.map(({ course, section }) => (
                              <span
                                key={course}
                                style={getCourseStyle(course, courseHues)}
                                className="scheduler-course-block rounded px-1.5 py-0.5 text-xs"
                              >
                                <strong>
                                  {courseLabels[course] ?? course}
                                </strong>{" "}
                                {section || "(no meeting)"}
                              </span>
                            ))}
                          </div>
                        </details>
                      </td>
                      {rankingRules.map((rule, ruleIndex) => {
                        const score = variant.scores[ruleIndex];
                        const metricValue =
                          typeof score === "number" && rule.direction === "desc"
                            ? -score
                            : score;
                        return (
                          <td
                            key={`${rule.metric}-${ruleIndex}`}
                            className="border-border-panel border-b px-3 py-2 tabular-nums"
                          >
                            {typeof metricValue === "number"
                              ? metricValue.toLocaleString(undefined, {
                                  maximumFractionDigits: 2,
                                })
                              : (metricValue ?? "—")}
                          </td>
                        );
                      })}
                      {engineFilterRules.map((rule, ruleIndex) => {
                        const value = variant.filter_stats?.[ruleIndex];
                        const formattedValue = value === undefined
                          ? "—"
                          : typeof value === "number"
                            ? value.toLocaleString(undefined, { maximumFractionDigits: 2 })
                            : typeof value === "boolean"
                              ? value ? "Pass" : "Fail"
                              : value;
                        return (
                          <td
                            key={`filter-${rule.metric}-${ruleIndex}`}
                            className="border-border-panel border-b px-3 py-2 tabular-nums"
                            title={`Backend-computed statistic; ${describeFilterRule(rule, metricById.get(rule.metric), courseLabels)}`}
                          >
                            {formattedValue}
                          </td>
                        );
                      })}
                    </tr>
                    {previewExpanded && (
                      <tr>
                        <td
                          id={`schedule-preview-${groupIndex}-${variant.index}`}
                          colSpan={3 + rankingRules.length + engineFilterRules.length}
                          className="border-border-panel bg-surface-1/50 border-b p-3"
                        >
                          <ScheduleVariantPreview
                            variant={variant}
                            groupIndex={groupIndex}
                            courseHues={courseHues}
                            courseLabels={courseLabels}
                            sectionCells={sectionCells}
                            slotMinutes={slotMinutes}
                          />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
        <footer className="border-border-panel flex items-center justify-between gap-3 border-t px-4 py-3 text-sm">
          <span className="text-text-muted">
            {orderedVariants.length === 0
              ? "No possibilities"
              : `Showing ${currentPage * pageSize + 1}–${Math.min(
                  (currentPage + 1) * pageSize,
                  orderedVariants.length,
                )} of ${orderedVariants.length}`}
          </span>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={currentPage === 0}
              onClick={() => setPage(currentPage - 1)}
              className="border-input-border rounded border px-2 py-1 disabled:opacity-50"
            >
              Previous
            </button>
            <button
              type="button"
              disabled={currentPage >= pageCount - 1}
              onClick={() => setPage(currentPage + 1)}
              className="border-input-border rounded border px-2 py-1 disabled:opacity-50"
            >
              Next
            </button>
          </div>
        </footer>
      </div>
    </dialog>
  );
}

function escapeXml(value: string): string {
  return value.replace(/[<>&"']/g, (character) => {
    switch (character) {
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case "&":
        return "&amp;";
      case '"':
        return "&quot;";
      default:
        return "&apos;";
    }
  });
}

function createScheduleSvg(
  variant: ScheduleResult,
  groupIndex: number,
  courseHues: Record<string, number>,
  courseLabels: Record<string, string>,
  sectionCells: SectionCells,
  slotMinutes: number,
): { markup: string; width: number; height: number } {
  const rows = getScheduleRows([variant], variant, sectionCells, slotMinutes);
  const width = 1200;
  const timeColumnWidth = 78;
  const rightPadding = 20;
  const dayColumnWidth = (width - timeColumnWidth - rightPadding) / DAYS.length;
  const headerHeight = 104;
  const rowHeight = slotMinutes === 60 ? 30 : 12;
  const height = headerHeight + rows.length * rowHeight + 20;
  const rowIndexBySlot = new Map(rows.map((row, index) => [row.slot, index]));
  const courseSummary = variant.assignment
    .map(
      ({ course, section }) =>
        `${courseLabels[course] ?? course}: ${section || "(no meeting)"}`,
    )
    .join(" · ");
  const lines: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect width="${width}" height="${height}" fill="#ffffff"/>`,
    `<text x="20" y="38" fill="#1f2933" font-family="Arial, sans-serif" font-size="24" font-weight="700">Schedule option ${groupIndex} · possibility ${variant.index}</text>`,
  ];
  if (courseSummary) {
    lines.push(
      `<text x="20" y="62" fill="#42516d" font-family="Arial, sans-serif" font-size="12" textLength="${width - 40}" lengthAdjust="spacingAndGlyphs">${escapeXml(courseSummary)}</text>`,
    );
  }

  DAYS.forEach((day, dayIndex) => {
    const x = timeColumnWidth + dayIndex * dayColumnWidth;
    lines.push(
      `<text x="${x + dayColumnWidth / 2}" y="91" text-anchor="middle" fill="#1f2933" font-family="Arial, sans-serif" font-size="14" font-weight="700">${day}</text>`,
      `<line x1="${x}" y1="${headerHeight}" x2="${x}" y2="${height - 20}" stroke="#d2daea"/>`,
    );
  });
  lines.push(
    `<line x1="${width - rightPadding}" y1="${headerHeight}" x2="${width - rightPadding}" y2="${height - 20}" stroke="#d2daea"/>`,
  );

  rows.forEach((row, rowIndex) => {
    const y = headerHeight + rowIndex * rowHeight;
    const stroke = row.hourTick ? "#a8b4c7" : "#e4e9f0";
    lines.push(
      `<line x1="${timeColumnWidth}" y1="${y}" x2="${width - rightPadding}" y2="${y}" stroke="${stroke}"/>`,
    );
    if (row.hourTick) {
      lines.push(
        `<text x="${timeColumnWidth - 10}" y="${y + 13}" text-anchor="end" fill="#42516d" font-family="Arial, sans-serif" font-size="11">${row.time}</text>`,
      );
    }
  });
  lines.push(
    `<line x1="${timeColumnWidth}" y1="${height - 20}" x2="${width - rightPadding}" y2="${height - 20}" stroke="#a8b4c7"/>`,
  );

  variant.assignment.forEach(({ course, section }) => {
    const positionsByDay = new Map<number, number[]>();
    (sectionCells[course]?.[section] ?? []).forEach(({ day, slot }) => {
      const slots = positionsByDay.get(day) ?? [];
      slots.push(slot);
      positionsByDay.set(day, slots);
    });

    positionsByDay.forEach((slots, day) => {
      const orderedSlots = [...new Set(slots)].sort(
        (left, right) => left - right,
      );
      if (orderedSlots.length === 0) {
        return;
      }
      let start = orderedSlots[0];
      let previous = start;
      const addBlock = (firstSlot: number, lastSlot: number) => {
        const firstRow = rowIndexBySlot.get(firstSlot);
        if (firstRow === undefined) {
          return;
        }
        const x = timeColumnWidth + day * dayColumnWidth + 4;
        const y = headerHeight + firstRow * rowHeight + 1;
        const blockHeight = (lastSlot - firstSlot + 1) * rowHeight - 2;
        const hue = courseHues[course] ?? 0;
        const courseCode = course.split(":")[0];
        const title = `${courseCode} · ${section || "(no meeting)"}`;
        lines.push(
          `<g><title>${escapeXml(title)}</title><rect x="${x}" y="${y}" width="${dayColumnWidth - 8}" height="${blockHeight}" rx="5" fill="hsl(${hue}, 88%, 84%)" stroke="hsl(${hue}, 65%, 48%)"/>`,
        );
        lines.push(
          `<text x="${x + (dayColumnWidth - 8) / 2}" y="${y + blockHeight / 2 + 3}" text-anchor="middle" fill="hsl(${hue}, 65%, 24%)" font-family="Arial, sans-serif" font-size="9" font-weight="700">${escapeXml(title)}</text>`,
        );
        lines.push("</g>");
      };

      orderedSlots.slice(1).forEach((slot) => {
        if (slot !== previous + 1) {
          addBlock(start, previous);
          start = slot;
        }
        previous = slot;
      });
      addBlock(start, previous);
    });
  });

  lines.push("</svg>");
  return { markup: lines.join(""), width, height };
}

function triggerDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

async function downloadSchedulePng(
  markup: string,
  width: number,
  height: number,
  filename: string,
) {
  const svgUrl = URL.createObjectURL(
    new Blob([markup], { type: "image/svg+xml;charset=utf-8" }),
  );
  try {
    const image = new Image();
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () =>
        reject(new Error("Could not render the schedule image."));
      image.src = svgUrl;
    });

    const canvas = document.createElement("canvas");
    canvas.width = width * 2;
    canvas.height = height * 2;
    const context = canvas.getContext("2d");
    if (!context) {
      throw new Error("Your browser could not create the schedule image.");
    }
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);

    const png = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) {
          resolve(blob);
        } else {
          reject(
            new Error("Your browser could not encode the schedule image."),
          );
        }
      }, "image/png");
    });
    triggerDownload(png, filename);
  } finally {
    URL.revokeObjectURL(svgUrl);
  }
}

function printSchedulePdf(markup: string) {
  const printWindow = window.open("", "_blank");
  if (!printWindow) {
    throw new Error("Allow pop-ups to open the print view and save a PDF.");
  }
  printWindow.opener = null;
  const html = `<!doctype html>
    <html>
      <head>
        <meta charset="utf-8">
        <title>UofTExplorer schedule</title>
        <style>
          @page { size: landscape; margin: 12mm; }
          body { margin: 0; font-family: Arial, sans-serif; }
          svg { display: block; width: auto; max-width: 100%; max-height: calc(100vh - 24mm); height: auto; margin: 0 auto; object-fit: contain; }
        </style>
      </head>
      <body>${markup}</body>
    </html>`;
  const printUrl = URL.createObjectURL(
    new Blob([html], { type: "text/html;charset=utf-8" }),
  );
  printWindow.addEventListener(
    "load",
    () => {
      printWindow.focus();
      printWindow.addEventListener(
        "afterprint",
        () => {
          URL.revokeObjectURL(printUrl);
          printWindow.close();
        },
        { once: true },
      );
      printWindow.print();
    },
    { once: true },
  );
  printWindow.location.href = printUrl;
}

function ScheduleVariantPreview({
  variant,
  groupIndex,
  courseHues,
  courseLabels,
  sectionCells,
  slotMinutes,
}: {
  variant: ScheduleResult;
  groupIndex: number;
  courseHues: Record<string, number>;
  courseLabels: Record<string, string>;
  sectionCells: SectionCells;
  slotMinutes: number;
}) {
  const rows = getScheduleRows([variant], variant, sectionCells, slotMinutes);
  const rowHeight = slotMinutes === 60 ? 22 : 12;
  const [isExporting, setIsExporting] = useState(false);
  const [exportError, setExportError] = useState("");
  const filename = `scheduler-option-${groupIndex}-possibility-${variant.index}`;
  const createExport = () =>
    createScheduleSvg(
      variant,
      groupIndex,
      courseHues,
      courseLabels,
      sectionCells,
      slotMinutes,
    );
  const handlePngExport = async () => {
    setIsExporting(true);
    setExportError("");
    try {
      const { markup, width, height } = createExport();
      await downloadSchedulePng(markup, width, height, `${filename}.png`);
    } catch (exportFailure) {
      setExportError(
        exportFailure instanceof Error
          ? exportFailure.message
          : "Could not export the schedule image.",
      );
    } finally {
      setIsExporting(false);
    }
  };
  const handlePdfExport = () => {
    setExportError("");
    try {
      printSchedulePdf(createExport().markup);
    } catch (exportFailure) {
      setExportError(
        exportFailure instanceof Error
          ? exportFailure.message
          : "Could not open the print view.",
      );
    }
  };

  return (
    <section className="border-border-panel bg-panel-bg rounded-md border p-3">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-text-secondary text-sm font-semibold">
          Preview — possibility {variant.index}
        </h3>
        <div className="flex gap-2">
          <button
            type="button"
            disabled={isExporting}
            onClick={handlePngExport}
            className="border-input-border hover:bg-surface-1 rounded border px-2.5 py-1.5 text-xs font-semibold disabled:opacity-50"
          >
            {isExporting ? "Creating image…" : "Download PNG"}
          </button>
          <button
            type="button"
            onClick={handlePdfExport}
            className="border-input-border hover:bg-surface-1 rounded border px-2.5 py-1.5 text-xs font-semibold"
          >
            Print / Save PDF
          </button>
        </div>
      </div>
      {exportError && (
        <p role="alert" className="text-error mb-2 text-xs">
          {exportError}
        </p>
      )}
      <div className="border-border-panel max-h-[26rem] overflow-auto rounded-md border">
        <table className="w-full min-w-[44rem] table-fixed border-collapse text-center text-xs">
          <thead className="bg-surface-1 text-text-secondary sticky top-0">
            <tr>
              <th className="w-16 px-2 py-2">Time</th>
              {DAYS.map((day) => (
                <th key={day} className="px-2 py-2">
                  {day}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.slot} style={{ height: rowHeight }}>
                <th
                  className={`border-border-panel text-text-muted px-2 py-0 font-medium ${
                    row.hourTick ? "border-t" : ""
                  }`}
                >
                  {row.hourTick ? row.time : ""}
                </th>
                {row.cells.map((courses, dayIndex) => (
                  <td
                    key={DAYS[dayIndex]}
                    className={`border-border-panel px-1 py-0 align-top ${
                      row.hourTick ? "border-t" : ""
                    }`}
                  >
                    <div
                      className="flex flex-col gap-0"
                      style={{ height: rowHeight }}
                    >
                      {courses.map((course) => {
                        const isStart = row.starts[dayIndex].includes(course);
                        const isEnd = row.ends[dayIndex].includes(course);
                        return (
                          <span
                            key={course}
                            style={getCourseStyle(course, courseHues)}
                            className={`scheduler-course-block flex min-h-0 flex-1 items-center justify-center px-1 py-0 text-center text-[0.6rem] leading-none font-semibold ${
                              isStart ? "rounded-t" : ""
                            } ${isEnd ? "rounded-b" : ""}`}
                            title={courseLabels[course] ?? course}
                          >
                            {isStart ? (courseLabels[course] ?? course) : null}
                          </span>
                        );
                      })}
                    </div>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function ScheduleGroupCard({
  group,
  groupableCourses,
  courseHues,
  sectionCells,
  courseLabels,
  rankingRules,
  engineFilterRules,
  effectMetrics,
  liveRanked,
  focusedSections,
  onFocusChange,
  onFocusVariant,
  slotMinutes,
}: {
  group: ScheduleGroup;
  groupableCourses: string[];
  courseHues: Record<string, number>;
  sectionCells: SectionCells;
  courseLabels: Record<string, string>;
  rankingRules: EffectRule[];
  engineFilterRules: EffectRule[];
  effectMetrics: EffectMetric[];
  liveRanked: boolean;
  focusedSections: FocusedSections;
  onFocusChange: FocusChange;
  onFocusVariant: FocusVariantChange;
  slotMinutes: number;
}) {
  const [inspectOpen, setInspectOpen] = useState(false);
  const [isGridExporting, setIsGridExporting] = useState(false);
  const [gridExportError, setGridExportError] = useState("");
  const matchingVariants = group.variants.filter((variant) =>
    Object.entries(focusedSections).every(([course, section]) =>
      variant.assignment.some(
        (assignment) =>
          assignment.course === course && assignment.section === section,
      ),
    ),
  );
  const focusedVariantIndex =
    Object.keys(focusedSections).length > 0 && matchingVariants.length === 1
      ? matchingVariants[0].index
      : null;
  const representative = matchingVariants[0] ?? group.variants[0];
  const visibleVariants =
    matchingVariants.length > 0 ? matchingVariants : [representative];
  const choicesByCourse = new Map<string, Set<string>>();

  group.variants.forEach((variant) => {
    variant.assignment.forEach(({ course, section }) => {
      if (groupableCourses.includes(course)) {
        const choices = choicesByCourse.get(course) ?? new Set<string>();
        choices.add(section);
        choicesByCourse.set(course, choices);
      }
    });
  });

  const varyingCourses = groupableCourses.filter(
    (course) => (choicesByCourse.get(course)?.size ?? 0) > 1,
  );
  const resolvedAssignments = groupableCourses
    .filter((course) => !varyingCourses.includes(course))
    .flatMap((course) => {
      const section = representative.assignment.find(
        (assignment) => assignment.course === course,
      )?.section;
      return section === undefined ? [] : [{ course, section }];
    });
  const fixedAssignments = [...group.common_assignment, ...resolvedAssignments];
  const rows = getScheduleRows(
    visibleVariants,
    representative,
    sectionCells,
    slotMinutes,
  );
  const minRowHeight =
    slotMinutes === 60 ? MIN_HOURLY_ROW_HEIGHT : MIN_TEN_MINUTE_ROW_HEIGHT;
  const maxRowHeight =
    slotMinutes === 60 ? MAX_HOURLY_ROW_HEIGHT : MAX_TEN_MINUTE_ROW_HEIGHT;
  const baseRowHeight = Math.min(
    maxRowHeight,
    Math.max(minRowHeight, TARGET_TIMETABLE_HEIGHT / rows.length),
  );

  const ghostBlocks = new Map<string, Map<string, GhostChoice>>();
  visibleVariants.forEach((variant) => {
    variant.assignment.forEach(({ course, section }) => {
      if (!varyingCourses.includes(course)) {
        return;
      }
      sectionCells[course]?.[section]?.forEach(({ slot, day }) => {
        const cellKey = `${slot}-${day}`;
        const choices =
          ghostBlocks.get(cellKey) ?? new Map<string, GhostChoice>();
        choices.set(JSON.stringify([course, section]), { course, section });
        ghostBlocks.set(cellKey, choices);
      });
    });
  });

  const rowHeights = new Map<number, number>();
  rows.forEach((row) => {
    let maxStackCount = 0;
    row.cells.forEach((courses, day) => {
      const fixedCount = courses.filter(
        (course) => !varyingCourses.includes(course),
      ).length;
      const ghostCourses = new Set(
        [...(ghostBlocks.get(`${row.slot}-${day}`)?.values() ?? [])].map(
          ({ course }) => course,
        ),
      );
      maxStackCount = Math.max(maxStackCount, fixedCount + ghostCourses.size);
    });
    rowHeights.set(
      row.slot,
      maxStackCount > 2
        ? Math.max(
            baseRowHeight,
            Math.max(minRowHeight, MIN_HOURLY_ROW_HEIGHT) * maxStackCount,
          )
        : baseRowHeight,
    );
  });
  const focusVariant = (variant: ScheduleResult) => {
    const sections = Object.fromEntries(
      variant.assignment
        .filter(({ course }) => groupableCourses.includes(course))
        .map(({ course, section }) => [course, section]),
    );
    onFocusVariant(group.index, sections);
  };
  const createGridExport = () =>
    createScheduleSvg(
      representative,
      group.index,
      courseHues,
      courseLabels,
      sectionCells,
      slotMinutes,
    );
  const exportGridPng = async () => {
    setIsGridExporting(true);
    setGridExportError("");
    try {
      const { markup, width, height } = createGridExport();
      await downloadSchedulePng(
        markup,
        width,
        height,
        `scheduler-option-${group.index}-grid.png`,
      );
    } catch (failure) {
      setGridExportError(
        failure instanceof Error
          ? failure.message
          : "Could not export this schedule grid.",
      );
    } finally {
      setIsGridExporting(false);
    }
  };
  const printGridPdf = () => {
    setGridExportError("");
    try {
      printSchedulePdf(createGridExport().markup);
    } catch (failure) {
      setGridExportError(
        failure instanceof Error
          ? failure.message
          : "Could not open the print view.",
      );
    }
  };

  return (
    <article className="border-border-panel bg-panel-bg shadow-card mb-5 overflow-hidden rounded-xl border">
      <div className="border-border-panel flex flex-col gap-1.5 border-b p-2.5">
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
          <h2 className="text-sm font-semibold">
            Schedule option {group.index}
          </h2>
          <div className="flex items-center gap-2">
            <span className="text-text-muted text-xs">
              {matchingVariants.length} possible timetable
              {matchingVariants.length === 1 ? "" : "s"}
            </span>
            <button
              type="button"
              disabled={matchingVariants.length === 0}
              aria-haspopup="dialog"
              onClick={() => setInspectOpen(true)}
              className="border-input-border bg-surface-1 text-text-secondary hover:bg-panel-bg focus-visible:outline-primary rounded-md border px-2.5 py-1 text-xs font-semibold shadow-sm focus-visible:outline focus-visible:outline-2 disabled:opacity-50"
            >
              {rankingRules.length > 0
                ? "Inspect rankings"
                : "Inspect timetables"}
            </button>
            <button
              type="button"
              disabled={isGridExporting}
              onClick={exportGridPng}
              title="Download this grid as PNG"
              className="border-input-border hover:bg-surface-1 rounded border px-2 py-1 text-xs font-semibold disabled:opacity-50"
            >
              {isGridExporting ? "Creating…" : "PNG"}
            </button>
            <button
              type="button"
              onClick={printGridPdf}
              title="Print or save this grid as PDF"
              className="border-input-border hover:bg-surface-1 rounded border px-2 py-1 text-xs font-semibold"
            >
              PDF
            </button>
          </div>
        </div>
        {gridExportError && (
          <p role="alert" className="text-error text-xs">
            {gridExportError}
          </p>
        )}
        <div className="flex flex-wrap gap-1.5">
          {fixedAssignments.map(({ course, section }) => {
            const isFocused = Object.hasOwn(focusedSections, course);
            return (
              <span
                key={course}
                style={getCourseStyle(course, courseHues)}
                className={`scheduler-course-block border-input-border rounded-md border px-1.5 py-0.5 text-[11px] ${
                  isFocused ? "border-primary/40" : ""
                }`}
              >
                <strong>{courseLabels[course] ?? course}</strong>{" "}
                {section || "(no meeting)"}
                {isFocused && (
                  <span className="text-text-muted ml-1 font-medium">Kept</span>
                )}
              </span>
            );
          })}
          {fixedAssignments.length === 0 && (
            <span className="text-text-muted text-xs">
              No sections are held constant for this option
            </span>
          )}
        </div>
        {(varyingCourses.length > 0 ||
          Object.keys(focusedSections).length > 0) && (
          <div className="border-border-panel bg-surface-1 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border px-2 py-1">
            {varyingCourses.map((course) => {
              const currentSection = focusedSections[course];
              const selectValue =
                currentSection === undefined
                  ? ANY_SECTION
                  : currentSection || EMPTY_SECTION;
              return (
                <label
                  key={course}
                  className="text-text-muted flex min-w-0 items-center gap-1.5 text-xs"
                >
                  <span
                    title={courseLabels[course] ?? course}
                    style={getCourseStyle(course, courseHues)}
                    className="scheduler-course-block max-w-28 truncate rounded px-1 py-0.5 font-medium"
                  >
                    {courseLabels[course] ?? course}
                  </span>
                  <select
                    aria-label={`Keep section for ${courseLabels[course] ?? course}`}
                    value={selectValue}
                    style={getCourseStyle(course, courseHues)}
                    onChange={(event) => {
                      const value = event.currentTarget.value;
                      onFocusChange(
                        group.index,
                        course,
                        value === ANY_SECTION
                          ? null
                          : value === EMPTY_SECTION
                            ? ""
                            : value,
                      );
                    }}
                    className="scheduler-course-block border-input-border max-w-32 rounded border px-1.5 py-1 text-xs"
                  >
                    <option value={ANY_SECTION}>Any</option>
                    {[...(choicesByCourse.get(course) ?? [])].map((section) => (
                      <option
                        key={section || EMPTY_SECTION}
                        value={section || EMPTY_SECTION}
                      >
                        {section || "(no meeting)"}
                      </option>
                    ))}
                  </select>
                </label>
              );
            })}
            {varyingCourses.length > 0 && (
              <span className="text-text-muted text-[11px]">
                Click a faint block to keep it.
              </span>
            )}
            {Object.keys(focusedSections).length > 0 && (
              <button
                type="button"
                onClick={() => onFocusChange(group.index, "", null)}
                aria-label="Clear kept sections"
                title="Clear kept sections"
                className="text-link hover:text-link-hover ml-auto rounded px-1 text-xs underline"
              >
                Clear
              </button>
            )}
          </div>
        )}
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[44rem] table-fixed border-collapse text-center text-xs">
          <thead className="bg-surface-1 text-text-secondary">
            <tr>
              <th className="w-16 px-2 py-3">Time</th>
              {DAYS.map((day) => (
                <th key={day} className="px-2 py-3">
                  {day}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const rowHeight = rowHeights.get(row.slot) ?? baseRowHeight;
              return (
                <tr key={row.slot} style={{ height: rowHeight }}>
                  <th
                    className={`border-border-panel text-text-muted px-2 py-0 font-medium ${
                      row.hourTick ? "border-t" : ""
                    }`}
                  >
                    {row.hourTick ? row.time : ""}
                  </th>
                  {row.cells.map((courses, dayIndex) => {
                    const fixedCourses = courses.filter(
                      (course) => !varyingCourses.includes(course),
                    );
                    const ghosts = [
                      ...(ghostBlocks
                        .get(`${row.slot}-${dayIndex}`)
                        ?.values() ?? []),
                    ];
                    const ghostGroups = new Map<string, string[]>();
                    ghosts.forEach(({ course, section }) => {
                      const sections = ghostGroups.get(course) ?? [];
                      if (!sections.includes(section)) {
                        sections.push(section);
                      }
                      ghostGroups.set(course, sections);
                    });

                    return (
                      <td
                        key={DAYS[dayIndex]}
                        className={`border-border-panel px-1 py-0 align-top ${
                          row.hourTick ? "border-t" : ""
                        }`}
                      >
                        <div
                          className="flex flex-col gap-0"
                          style={{ height: rowHeight }}
                        >
                          {fixedCourses.map((course) => {
                            const isStart =
                              row.starts[dayIndex].includes(course);
                            const isEnd = row.ends[dayIndex].includes(course);
                            const isFocused = Object.hasOwn(
                              focusedSections,
                              course,
                            );
                            return isFocused ? (
                              <button
                                key={course}
                                type="button"
                                title={`${courseLabels[course] ?? course} section is kept; click to allow any section`}
                                aria-label={`Allow any section for ${courseLabels[course] ?? course}; current section ${focusedSections[course] || "has no meeting"}`}
                                onClick={() =>
                                  onFocusChange(group.index, course, null)
                                }
                                style={getCourseStyle(course, courseHues)}
                                className={`scheduler-course-block border-primary/40 focus-visible:outline-primary flex min-h-0 flex-1 items-center justify-center border-x px-1 py-0 text-center text-[0.55rem] leading-[0.55rem] font-semibold hover:opacity-75 focus-visible:outline focus-visible:outline-2 ${
                                  isStart ? "rounded-t border-t-2" : ""
                                } ${isEnd ? "rounded-b border-b-2" : ""}`}
                              >
                                {isStart ? (
                                  <>
                                    {courseLabels[course] ?? course}
                                    <span className="text-text-muted ml-1 font-normal">
                                      Kept
                                    </span>
                                  </>
                                ) : null}
                              </button>
                            ) : (
                              <span
                                key={course}
                                title={courseLabels[course] ?? course}
                                style={getCourseStyle(course, courseHues)}
                                className={`scheduler-course-block flex min-h-0 flex-1 items-center justify-center px-1 py-0 text-center text-[0.55rem] leading-[0.55rem] font-semibold ${
                                  isStart ? "rounded-t" : ""
                                } ${isEnd ? "rounded-b" : ""}`}
                              >
                                {isStart
                                  ? (courseLabels[course] ?? course)
                                  : null}
                              </span>
                            );
                          })}
                          {[...ghostGroups].map(([course, sections]) => {
                            const isStart = sections.some((section) =>
                              isSectionStart(
                                sectionCells,
                                course,
                                section,
                                row.slot,
                                dayIndex,
                              ),
                            );
                            const isEnd = sections.some((section) =>
                              isSectionEnd(
                                sectionCells,
                                course,
                                section,
                                row.slot,
                                dayIndex,
                              ),
                            );
                            const isFocusedChoice =
                              focusedSections[course] !== undefined &&
                              sections.includes(focusedSections[course]);
                            const groupClass = `scheduler-course-block flex min-h-0 flex-1 cursor-pointer items-center justify-center border-x border-input-border px-1 py-0 text-center text-[0.55rem] leading-[0.55rem] ${isFocusedChoice ? "border-primary border-solid opacity-100" : "border-dashed opacity-55 hover:opacity-100"} focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary ${
                              isStart ? "rounded-t border-t" : ""
                            } ${isEnd ? "rounded-b border-b" : ""}`;

                            if (sections.length > 1) {
                              if (!isStart) {
                                return (
                                  <span
                                    key={course}
                                    title={`${sections.length} sections overlap in this time block`}
                                    style={getCourseStyle(course, courseHues)}
                                    className={`${groupClass} cursor-default`}
                                  />
                                );
                              }

                              const currentSection = focusedSections[course];
                              const selectedSection =
                                currentSection !== undefined &&
                                sections.includes(currentSection)
                                  ? currentSection || EMPTY_SECTION
                                  : ANY_SECTION;
                              return (
                                <select
                                  key={course}
                                  aria-label={`Choose ${courseLabels[course] ?? course} section at ${row.time} on ${DAYS[dayIndex]}`}
                                  title={`${sections.length} sections overlap in this time block`}
                                  value={selectedSection}
                                  onChange={(event) => {
                                    const value = event.currentTarget.value;
                                    onFocusChange(
                                      group.index,
                                      course,
                                      value === ANY_SECTION
                                        ? null
                                        : value === EMPTY_SECTION
                                          ? ""
                                          : value,
                                    );
                                  }}
                                  style={getCourseStyle(course, courseHues)}
                                  className={groupClass}
                                >
                                  <option value={ANY_SECTION}>
                                    Choose from {sections.length} sections
                                  </option>
                                  {sections.map((section) => (
                                    <option
                                      key={section || EMPTY_SECTION}
                                      value={section || EMPTY_SECTION}
                                    >
                                      {focusedSections[course] === section
                                        ? "✓ "
                                        : ""}
                                      {section || "(no meeting)"}
                                    </option>
                                  ))}
                                </select>
                              );
                            }

                            const section = sections[0];
                            const isSelected =
                              focusedSections[course] === section;
                            return (
                              <button
                                key={course}
                                type="button"
                                title={
                                  isSelected
                                    ? `Allow any section for ${courseLabels[course] ?? course}`
                                    : `Choose ${section || "no meeting"} for ${courseLabels[course] ?? course}`
                                }
                                aria-label={
                                  isSelected
                                    ? `Allow any section for ${courseLabels[course] ?? course}`
                                    : `Keep ${courseLabels[course] ?? course} on ${section || "no meeting"}`
                                }
                                onClick={() =>
                                  onFocusChange(
                                    group.index,
                                    course,
                                    isSelected ? null : section,
                                  )
                                }
                                style={getCourseStyle(course, courseHues)}
                                aria-pressed={isSelected}
                                className={groupClass}
                              >
                                {isStart ? (
                                  <span className="block font-semibold whitespace-nowrap">
                                    {isSelected ? "✓ " : ""}
                                    {section || "(no meeting)"}
                                  </span>
                                ) : null}
                              </button>
                            );
                          })}
                        </div>
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {inspectOpen && (
        <VariantInspectionDialog
          groupIndex={group.index}
          variants={group.variants}
          courseHues={courseHues}
          courseLabels={courseLabels}
          sectionCells={sectionCells}
          slotMinutes={slotMinutes}
          groupableCourses={groupableCourses}
          focusedVariantIndex={focusedVariantIndex}
          rankingRules={rankingRules}
          engineFilterRules={engineFilterRules}
          metrics={effectMetrics}
          liveRanked={liveRanked}
          onFocusVariant={focusVariant}
          onClose={() => setInspectOpen(false)}
        />
      )}
    </article>
  );
}

async function responseError(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: string };
    return body.error ?? `Request failed (${response.status}).`;
  } catch {
    return `Request failed (${response.status}).`;
  }
}

async function loadCourseOfferings(
  courseCode: string,
  session: string,
): Promise<SelectedCourse> {
  const params = new URLSearchParams({ session });
  const response = await fetch(
    `/api/scheduler/course/${encodeURIComponent(courseCode)}?${params}`,
  );
  if (!response.ok) {
    throw new Error(await responseError(response));
  }
  return (await response.json()) as SelectedCourse;
}

function createCourseQuery(
  courses: SelectedCourse[],
): Record<string, { code: string; meetings: CourseSection["meetings"] }[]> {
  return Object.fromEntries(
    courses.flatMap((course) =>
      course.components.map((component) => [
        component.key,
        component.sections.map(({ code, meetings }) => ({ code, meetings })),
      ]),
    ),
  );
}

export default function Scheduler() {
  const [options, setOptions] = useState<SchedulerOptions | null>(null);
  const [inputMode, setInputMode] = useState<"courses" | "json">("courses");
  const [selectedFile, setSelectedFile] = useState("");
  const [queryText, setQueryText] = useState("");
  const [sessions, setSessions] = useState<TimetableSession[]>([]);
  const [selectedSession, setSelectedSession] = useState("");
  const [sessionError, setSessionError] = useState("");
  const [courseSearch, setCourseSearch] = useState("");
  const [courseResults, setCourseResults] = useState<CourseSearchResult[]>([]);
  const [courseError, setCourseError] = useState("");
  const [selectedCourses, setSelectedCourses] = useState<SelectedCourse[]>([]);
  const [isSearchingCourses, setIsSearchingCourses] = useState(false);
  const [loadingCourseCode, setLoadingCourseCode] = useState("");
  const [isRefreshingCourses, setIsRefreshingCourses] = useState(false);
  const [groupableCourses, setGroupableCourses] = useState<string[]>([]);
  const [engineEffects, setEngineEffects] = useState<EffectRule[]>([]);
  const [liveEffects, setLiveEffects] = useState<EffectRule[]>([]);
  const [limit, setLimit] = useState("24");
  const [result, setResult] = useState<SolveResponse | null>(null);
  const [focusedSections, setFocusedSections] = useState<
    Record<number, FocusedSections>
  >({});
  const [error, setError] = useState("");
  const [isBuilding, setIsBuilding] = useState(false);
  const [savedSnapshot, setSavedSnapshot] = useState<string | null>(null);
  const [saveMessage, setSaveMessage] = useState("");
  const [persistenceReady, setPersistenceReady] = useState(false);
  const [saveSlots, setSaveSlots] = useState<SchedulerSaveSlot[]>([]);
  const [activeSlotId, setActiveSlotId] = useState("");
  const [newSlotName, setNewSlotName] = useState("");
  const persistedState = useMemo<PersistedSchedulerState>(
    () => ({
      inputMode,
      selectedFile,
      queryText,
      selectedSession,
      selectedCourses,
      groupableCourses,
      engineEffects,
      liveEffects,
      limit,
      result,
    }),
    [
      inputMode,
      selectedFile,
      queryText,
      selectedSession,
      selectedCourses,
      groupableCourses,
      engineEffects,
      liveEffects,
      limit,
      result,
    ],
  );
  const currentSnapshot = JSON.stringify(persistedState);
  const isUnsaved = persistenceReady && currentSnapshot !== savedSnapshot;
  const courseComponents = selectedCourses.flatMap(
    (course) => course.components,
  );
  const courseKeys =
    inputMode === "courses"
      ? courseComponents.map((component) => component.key)
      : (parseCourseKeys(queryText) ?? []);
  const courseLabels = Object.fromEntries(
    courseComponents.map((component) => [
      component.key,
      `${component.key.split(":")[0]} ${component.label}`,
    ]),
  );
  const courseHues = getCourseHues(courseKeys);
  const availableEffectSections = readEffectSections(
    inputMode,
    queryText,
    selectedCourses,
  );

  useEffect(() => {
    const controller = new AbortController();
    const loadOptions = async () => {
      try {
        const response = await fetch("/api/scheduler/options", {
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new Error(await responseError(response));
        }
        const data = (await response.json()) as SchedulerOptions;
        setOptions(data);
        try {
          const saved = localStorage.getItem(SCHEDULER_STORAGE_KEY);
          if (saved) {
            const parsed: unknown = JSON.parse(saved);
            if (
              isRecord(parsed) &&
              parsed.version === 2 &&
              Array.isArray(parsed.slots)
            ) {
              const slots = parsed.slots.filter(
                (slot): slot is SchedulerSaveSlot =>
                  isRecord(slot) &&
                  typeof slot.id === "string" &&
                  typeof slot.name === "string" &&
                  isRecord(slot.state),
              );
              setSaveSlots(slots);
            } else if (
              isRecord(parsed) &&
              parsed.version === 1 &&
              isRecord(parsed.state)
            ) {
              const state = parsed.state as unknown as PersistedSchedulerState;
              const migrated = {
                id: crypto.randomUUID(),
                name: "My schedule",
                state,
              };
              setSaveSlots([migrated]);
            }
          }
        } catch {
          // Keep the scheduler blank when storage is unavailable or malformed.
        }
        setSavedSnapshot(JSON.stringify(persistedState));
        setPersistenceReady(true);
      } catch (loadError) {
        if (!controller.signal.aborted) {
          setError(
            loadError instanceof Error
              ? loadError.message
              : "Could not load scheduler options.",
          );
        }
      }
    };

    void loadOptions();
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const loadSessions = async () => {
      try {
        const response = await fetch("/api/scheduler/sessions", {
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new Error(await responseError(response));
        }
        const data = (await response.json()) as {
          sessions: TimetableSession[];
        };
        setSessions(data.sessions);
      } catch (loadError) {
        if (!controller.signal.aborted) {
          setSessionError(
            loadError instanceof Error
              ? loadError.message
              : "Could not load available terms.",
          );
        }
      }
    };
    void loadSessions();
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!isUnsaved) return;
    const warnBeforeLeave = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warnBeforeLeave);
    const confirmInternalNavigation = (event: MouseEvent) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      )
        return;
      const target =
        event.target instanceof Element
          ? event.target.closest("a[href]")
          : null;
      if (
        !(target instanceof HTMLAnchorElement) ||
        target.target ||
        target.hasAttribute("download")
      )
        return;
      const destination = new URL(target.href, window.location.href);
      if (
        destination.origin !== window.location.origin ||
        destination.href === window.location.href
      )
        return;
      if (
        !window.confirm("You have unsaved scheduler changes. Leave this page?")
      ) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    document.addEventListener("click", confirmInternalNavigation, true);
    return () => {
      window.removeEventListener("beforeunload", warnBeforeLeave);
      document.removeEventListener("click", confirmInternalNavigation, true);
    };
  }, [isUnsaved]);

  const writeSaveSlots = (slots: SchedulerSaveSlot[], activeId: string) => {
    try {
      localStorage.setItem(
        SCHEDULER_STORAGE_KEY,
        JSON.stringify({ version: 2, slots, activeSlotId: activeId }),
      );
      setSaveSlots(slots);
      setActiveSlotId(activeId);
      setPersistenceReady(true);
      setSaveMessage("Saved in this browser.");
      return true;
    } catch {
      setSaveMessage(
        "Could not save. Browser storage may be full or unavailable.",
      );
      return false;
    }
  };

  const saveAsNewSlot = () => {
    const name = newSlotName.trim();
    if (!name) {
      setSaveMessage("Enter a name for this save.");
      return;
    }
    const slot = { id: crypto.randomUUID(), name, state: persistedState };
    if (writeSaveSlots([...saveSlots, slot], slot.id)) {
      setSavedSnapshot(currentSnapshot);
      setNewSlotName("");
    }
  };

  const overwriteActiveSlot = () => {
    const active = saveSlots.find((slot) => slot.id === activeSlotId);
    if (!active) {
      setSaveMessage("Choose a save slot to overwrite.");
      return;
    }
    if (
      !window.confirm(
        `Overwrite “${active.name}” with the current scheduler settings and results?`,
      )
    )
      return;
    const updated = saveSlots.map((slot) =>
      slot.id === activeSlotId ? { ...slot, state: persistedState } : slot,
    );
    if (writeSaveSlots(updated, activeSlotId))
      setSavedSnapshot(currentSnapshot);
  };

  const loadSaveSlot = (id: string) => {
    const slot = saveSlots.find((item) => item.id === id);
    if (!slot) return;
    if (
      isUnsaved &&
      !window.confirm(
        "You have unsaved changes. Load this save and discard them?",
      )
    )
      return;
    const state = slot.state;
    setInputMode(state.inputMode);
    setSelectedFile(state.selectedFile);
    setQueryText(state.queryText);
    setSelectedSession(state.selectedSession);
    setSelectedCourses(state.selectedCourses);
    setGroupableCourses(state.groupableCourses);
    setEngineEffects(state.engineEffects);
    setLiveEffects(state.liveEffects);
    setLimit(state.limit);
    setResult(state.result);
    setFocusedSections({});
    writeSaveSlots(saveSlots, id);
    setSavedSnapshot(JSON.stringify(state));
    setSaveMessage(`Loaded “${slot.name}”.`);
  };

  const deleteActiveSlot = () => {
    const deleted = saveSlots.find((slot) => slot.id === activeSlotId);
    if (!deleted) return;
    if (!window.confirm(`Delete the saved slot “${deleted.name}”?`)) return;
    const remaining = saveSlots.filter((slot) => slot.id !== activeSlotId);
    if (!writeSaveSlots(remaining, "")) return;
    setSavedSnapshot(null);
    setSaveMessage(`Deleted “${deleted.name}”. Current settings are unsaved.`);
  };

  useEffect(() => {
    const query = courseSearch.trim();
    if (inputMode !== "courses" || query.length < 2) {
      return;
    }

    const controller = new AbortController();
    const timeout = window.setTimeout(async () => {
      setIsSearchingCourses(true);
      setCourseError("");
      try {
        const params = new URLSearchParams({ q: query });
        const response = await fetch(`/api/scheduler/search?${params}`, {
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new Error(await responseError(response));
        }
        const data = (await response.json()) as {
          results: CourseSearchResult[];
        };
        setCourseResults(data.results);
      } catch (searchError) {
        if (!controller.signal.aborted) {
          setCourseError(
            searchError instanceof Error
              ? searchError.message
              : "Could not search the course catalog.",
          );
        }
      } finally {
        if (!controller.signal.aborted) {
          setIsSearchingCourses(false);
        }
      }
    }, 250);

    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [courseSearch, inputMode]);

  const addCourse = async (course: CourseSearchResult) => {
    if (
      !selectedSession ||
      selectedCourses.some((selected) => selected.code === course.code)
    ) {
      return;
    }

    setCourseError("");
    setLoadingCourseCode(course.code);
    try {
      const offerings = await loadCourseOfferings(course.code, selectedSession);
      if (offerings.components.length === 0) {
        throw new Error(
          `${course.code} has no sections with schedulable meeting times in this term.`,
        );
      }
      setSelectedCourses((selected) => [...selected, offerings]);
      setGroupableCourses((selected) => [
        ...new Set([
          ...selected,
          ...getDefaultGroupableCourses(
            offerings.components.map((component) => component.key),
          ),
        ]),
      ]);
      setCourseSearch("");
      setCourseResults([]);
      setResult(null);
      setFocusedSections({});
    } catch (addError) {
      setCourseError(
        addError instanceof Error
          ? addError.message
          : `Could not load ${course.code} sections.`,
      );
    } finally {
      setLoadingCourseCode("");
    }
  };

  const changeSession = async (session: string) => {
    setSelectedSession(session);
    setResult(null);
    setFocusedSections({});
    setSessionError("");
    if (selectedCourses.length === 0) {
      return;
    }

    setIsRefreshingCourses(true);
    try {
      const refreshedCourses: SelectedCourse[] = [];
      for (const course of selectedCourses) {
        refreshedCourses.push(await loadCourseOfferings(course.code, session));
      }
      setSelectedCourses(refreshedCourses);
      const sections = readEffectSections("courses", "", refreshedCourses);
      setEngineEffects((rules) => keepValidSectionEffects(rules, sections));
      setLiveEffects((rules) => keepValidSectionEffects(rules, sections));
    } catch (refreshError) {
      setSelectedCourses([]);
      setGroupableCourses([]);
      setEngineEffects((rules) => keepValidSectionEffects(rules, {}));
      setLiveEffects((rules) => keepValidSectionEffects(rules, {}));
      setCourseError(
        refreshError instanceof Error
          ? `${refreshError.message} Re-add courses for the selected term.`
          : "Could not refresh course sections for the selected term.",
      );
    } finally {
      setIsRefreshingCourses(false);
    }
  };

  const removeCourse = (courseCode: string) => {
    const remainingCourses = selectedCourses.filter(
      (course) => course.code !== courseCode,
    );
    const remainingKeys = new Set(
      remainingCourses.flatMap((course) =>
        course.components.map((component) => component.key),
      ),
    );
    const availableSections = readEffectSections(
      "courses",
      "",
      remainingCourses,
    );
    setSelectedCourses(remainingCourses);
    setEngineEffects((rules) =>
      keepValidSectionEffects(rules, availableSections),
    );
    setLiveEffects((rules) =>
      keepValidSectionEffects(rules, availableSections),
    );
    setGroupableCourses((selected) =>
      selected.filter((course) => remainingKeys.has(course)),
    );
    setResult(null);
    setFocusedSections({});
  };

  const buildSchedules = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError("");
    setResult(null);
    setFocusedSections({});

    let query: unknown;
    if (inputMode === "courses") {
      if (!selectedSession || selectedCourses.length === 0) {
        setError("Choose a term and add at least one course.");
        return;
      }
      const courseQuery = createCourseQuery(selectedCourses);
      if (Object.keys(courseQuery).length === 0) {
        setError("The selected courses have no schedulable section types.");
        return;
      }
      query = courseQuery;
    } else {
      try {
        query = JSON.parse(queryText);
      } catch {
        setError("Course data must be valid JSON.");
        return;
      }
    }
    const queryKeys = isRecord(query) ? Object.keys(query) : [];

    setIsBuilding(true);
    try {
      const response = await fetch("/api/scheduler/solve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query,
          engine_effects: engineEffects,
          limit: Number(limit),
          group_by: groupableCourses.filter((course) =>
            queryKeys.includes(course),
          ),
        }),
      });
      if (!response.ok) {
        throw new Error(await responseError(response));
      }
      const solved = (await response.json()) as SolveResponse;
      setResult({
        ...solved,
        engine_filter_rules: solved.filter_rules ?? engineEffects.filter(
          (rule) => rule.action === "filter",
        ),
      });
    } catch (solveError) {
      setError(
        solveError instanceof Error
          ? solveError.message
          : "Could not build schedules.",
      );
    } finally {
      setIsBuilding(false);
    }
  };

  const chooseDataFile = (filename: string) => {
    setInputMode("json");
    setSelectedFile(filename);
    setResult(null);
    setFocusedSections({});
    if (options) {
      const query = options.data_files[filename];
      setQueryText(JSON.stringify(query, null, 2));
      setGroupableCourses(getDefaultGroupableCourses(Object.keys(query)));
    }
  };

  const clearCourses = () => {
    if (
      !window.confirm(
        "Clear all selected courses and manual course data? This cannot be undone unless saved.",
      )
    )
      return;
    setSelectedCourses([]);
    setQueryText("");
    setGroupableCourses([]);
    setResult(null);
    setFocusedSections({});
    setCourseSearch("");
    setCourseResults([]);
    setCourseError("");
    setError("");
  };

  const clearEnginePreferences = () => {
    if (!window.confirm("Clear all engine preferences?")) return;
    setEngineEffects([]);
    setResult(null);
    setFocusedSections({});
  };

  const clearLivePreferences = () => {
    if (!window.confirm("Clear all live preferences?")) return;
    setLiveEffects([]);
  };

  const updateQueryText = (value: string) => {
    setQueryText(value);
    setResult(null);
    setFocusedSections({});
    const nextKeys = parseCourseKeys(value);
    if (nextKeys) {
      const availableSections = readEffectSections("json", value, []);
      setEngineEffects((rules) =>
        keepValidSectionEffects(rules, availableSections),
      );
      setLiveEffects((rules) =>
        keepValidSectionEffects(rules, availableSections),
      );
      setGroupableCourses((selected) => {
        const retained = selected.filter((course) => nextKeys.includes(course));
        const defaults = getDefaultGroupableCourses(nextKeys).filter(
          (course) => !retained.includes(course),
        );
        return [...retained, ...defaults];
      });
    }
  };

  const selectInputMode = (mode: "courses" | "json") => {
    setInputMode(mode);
    setCourseResults([]);
    setCourseError("");
    setIsSearchingCourses(false);
    setResult(null);
    setFocusedSections({});
    const availableSections = readEffectSections(
      mode,
      queryText,
      selectedCourses,
    );
    setEngineEffects((rules) =>
      keepValidSectionEffects(rules, availableSections),
    );
    setLiveEffects((rules) =>
      keepValidSectionEffects(rules, availableSections),
    );
    if (mode === "courses") {
      const keys = selectedCourses.flatMap((course) =>
        course.components.map((component) => component.key),
      );
      setGroupableCourses((selected) => [
        ...selected.filter((course) => keys.includes(course)),
        ...getDefaultGroupableCourses(keys).filter(
          (course) => !selected.includes(course),
        ),
      ]);
    } else {
      const keys = parseCourseKeys(queryText) ?? [];
      setGroupableCourses(getDefaultGroupableCourses(keys));
    }
  };
  const isBuildDisabled =
    isBuilding ||
    !options ||
    isRefreshingCourses ||
    Boolean(loadingCourseCode) ||
    (inputMode === "courses" &&
      (selectedCourses.length === 0 ||
        selectedCourses.some((course) => course.components.length === 0) ||
        !selectedSession));

  const updateFocusedSection = (
    groupIndex: number,
    course: string,
    section: string | null,
  ) => {
    setFocusedSections((current) => {
      const next = { ...current };
      if (!course) {
        delete next[groupIndex];
        return next;
      }

      const groupFocus = { ...(next[groupIndex] ?? {}) };
      if (section === null) {
        delete groupFocus[course];
      } else {
        groupFocus[course] = section;
      }
      if (Object.keys(groupFocus).length === 0) {
        delete next[groupIndex];
      } else {
        next[groupIndex] = groupFocus;
      }
      return next;
    });
  };
  const focusScheduleVariant = (
    groupIndex: number,
    sections: FocusedSections,
  ) => {
    setFocusedSections((current) => {
      const next = { ...current };
      if (Object.keys(sections).length === 0) {
        delete next[groupIndex];
      } else {
        next[groupIndex] = sections;
      }
      return next;
    });
  };

  const visibleGroups = useMemo(() => {
    if (!result) return [];
    const metricCache = new Map<ScheduleResult, ClientScheduleFacts>();
    const factsFor = (schedule: ScheduleResult) => {
      let facts = metricCache.get(schedule);
      if (!facts) {
        facts = createScheduleFacts(
          schedule,
          result.section_cells,
          result.slot_minutes,
        );
        metricCache.set(schedule, facts);
      }
      return facts;
    };
    const filters = liveEffects.filter((rule) => rule.action === "filter");
    const rankings = liveEffects.filter((rule) => rule.action === "rank");
    const groups = result.groups
      .map((group) => ({
        ...group,
        variants: group.variants
          .filter((schedule) => {
            const facts = factsFor(schedule);
            return filters.every((rule) => liveRuleMatches(facts, rule));
          })
          .sort((left, right) =>
            compareLiveRank(factsFor(left), factsFor(right), rankings),
          ),
      }))
      .filter((group) => group.variants.length > 0);
    if (rankings.length > 0) {
      groups.sort(
        (left, right) =>
          compareLiveRank(
            factsFor(left.variants[0]),
            factsFor(right.variants[0]),
            rankings,
          ) || left.index - right.index,
      );
    }
    return groups;
  }, [liveEffects, result]);
  const visibleScheduleCount = visibleGroups.reduce(
    (count, group) => count + group.variants.length,
    0,
  );

  return (
    <div className="bg-page-bg text-text-body min-h-full px-4 py-6 font-sans sm:px-6">
      <div className="mx-auto max-w-7xl">
        <header className="mb-4">
          <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-2">
            <div className="flex min-w-0 items-baseline gap-x-3 gap-y-1">
              <h1 className="shrink-0 text-2xl font-semibold">Scheduler</h1>
              <p className="text-text-muted text-sm">
                Find conflict-free weekly schedules from course meeting times.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <label className="text-text-muted flex items-center gap-1 text-xs">
                Save
                <select
                  value={activeSlotId}
                  onChange={(event) => loadSaveSlot(event.currentTarget.value)}
                  disabled={!persistenceReady || saveSlots.length === 0}
                  aria-label="Saved slots"
                  className="bg-input-bg border-input-border text-text-body rounded-md border px-2 py-1 text-sm"
                >
                  <option value="" disabled hidden />
                  {saveSlots.map((slot) => (
                    <option key={slot.id} value={slot.id}>
                      {slot.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="sr-only" htmlFor="scheduler-new-save-name">
                New save name (required)
              </label>
              <input
                id="scheduler-new-save-name"
                aria-label="New save name (required)"
                value={newSlotName}
                onChange={(event) => setNewSlotName(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    saveAsNewSlot();
                  }
                }}
                placeholder="Save name (required)"
                className="bg-input-bg border-input-border text-text-body w-36 rounded-md border px-2 py-1 text-sm"
              />
              <button
                type="button"
                onClick={saveAsNewSlot}
                disabled={!persistenceReady || !newSlotName.trim()}
                title={
                  newSlotName.trim()
                    ? "Save the current settings and results as a new slot"
                    : "Enter a name before saving a new slot"
                }
                className="border-border-panel bg-panel-bg hover:bg-surface-1 rounded-md border px-2.5 py-1 text-sm font-semibold disabled:opacity-50"
              >
                Save as new
              </button>
              <button
                type="button"
                onClick={overwriteActiveSlot}
                disabled={!activeSlotId}
                className="border-border-panel bg-panel-bg hover:bg-surface-1 rounded-md border px-2.5 py-1 text-sm font-semibold disabled:opacity-50"
              >
                Overwrite
              </button>
              <button
                type="button"
                onClick={deleteActiveSlot}
                disabled={!activeSlotId}
                className="text-error rounded-md px-2 py-1 text-sm font-semibold disabled:opacity-50"
              >
                Delete
              </button>
            </div>
          </div>
          <div className="mt-1 flex min-h-6 flex-wrap items-center justify-between gap-2">
            <span
              className={`text-xs ${isUnsaved ? "text-warning-text" : "text-text-muted"}`}
              aria-live="polite"
            >
              {isUnsaved
                ? "Unsaved changes"
                : saveMessage || "Saved state is up to date"}
            </span>
            {result && (
              <div className="flex flex-wrap items-center gap-3">
                <p className="text-text-muted text-xs">
                  {visibleGroups.length > 0 &&
                  result.count > visibleGroups.length
                    ? `Showing ${visibleGroups.length} of ${result.count} schedule options`
                    : `${visibleGroups.length} schedule option${visibleGroups.length === 1 ? "" : "s"}`}{" "}
                  across {visibleScheduleCount} returned timetable
                  {visibleScheduleCount === 1 ? "" : "s"}.
                </p>
                {options && (
                  <details className="group close-on-outclick relative">
                    <summary
                      title="Filter and reorder the schedules already returned"
                      className="border-border-panel bg-panel-bg text-text-secondary hover:bg-surface-1 flex cursor-pointer list-none items-center gap-2 rounded-md border px-2 py-1 text-xs font-semibold [&::-webkit-details-marker]:hidden"
                    >
                      Live preferences
                      <span className="bg-surface-1 text-text-muted rounded-full px-1.5 py-0.5 text-[10px]">
                        {liveEffects.length}
                      </span>
                      <DisclosureChevron />
                    </summary>
                    <div className="border-border-panel bg-surface-1 shadow-dropdown absolute right-0 z-40 mt-2 max-h-[75vh] w-96 max-w-[calc(100vw-2rem)] overflow-y-auto rounded-xl border p-4">
                      <div className="mb-3 flex justify-end">
                        <button
                          type="button"
                          onClick={clearLivePreferences}
                          className="text-error hover:bg-error/10 rounded px-2 py-1 text-xs font-semibold"
                        >
                          Clear live preferences
                        </button>
                      </div>
                      <EffectEditor
                        compact
                        title="Live preferences"
                        description="These rules filter and reorder the schedules already returned; changing them does not make another request."
                        rules={liveEffects}
                        onChange={setLiveEffects}
                        catalog={options.effect_catalog}
                        availableSections={availableEffectSections}
                      />
                    </div>
                  </details>
                )}
              </div>
            )}
          </div>
        </header>

        <div className="grid items-start gap-6 lg:grid-cols-[minmax(18rem,22rem)_minmax(0,1fr)]">
          <form
            onSubmit={buildSchedules}
            className="border-border-panel bg-panel-bg shadow-card rounded-xl border p-5"
          >
            <div
              aria-label="Scheduler input mode"
              className="border-border-panel mb-5 grid grid-cols-2 gap-1 rounded-lg border p-1"
            >
              <button
                type="button"
                aria-pressed={inputMode === "courses"}
                onClick={() => selectInputMode("courses")}
                className={`rounded-md px-3 py-2 text-sm font-semibold ${
                  inputMode === "courses"
                    ? "bg-primary text-white"
                    : "text-text-muted hover:bg-surface-1"
                }`}
              >
                Choose courses
              </button>
              <button
                type="button"
                aria-pressed={inputMode === "json"}
                onClick={() => selectInputMode("json")}
                className={`rounded-md px-3 py-2 text-sm font-semibold ${
                  inputMode === "json"
                    ? "bg-primary text-white"
                    : "text-text-muted hover:bg-surface-1"
                }`}
              >
                Manual setup
              </button>
            </div>

            {inputMode === "courses" ? (
              <div className="mb-5 space-y-2">
                <details
                  open
                  className="group border-border-panel bg-surface-1 rounded-lg border px-3"
                >
                  <summary className="flex cursor-pointer list-none items-center justify-between gap-2 py-3 text-sm font-semibold [&::-webkit-details-marker]:hidden">
                    <span>Term</span>
                    <span className="text-text-muted min-w-0 truncate text-xs font-normal">
                      {sessions.find(
                        (session) => session.value === selectedSession,
                      )?.label ?? "Choose a term"}
                    </span>
                    <DisclosureChevron />
                  </summary>
                  <div className="border-border-panel space-y-2 border-t pt-3 pb-3">
                    <div className="flex items-center gap-2">
                      <label
                        htmlFor="scheduler-session"
                        className="text-sm font-semibold"
                      >
                        Academic session
                      </label>
                      <InfoTip label="About choosing a term">
                        Schedules cover one term at a time. Full-year planning
                        is not available yet.
                      </InfoTip>
                    </div>
                    <select
                      id="scheduler-session"
                      value={selectedSession}
                      onChange={(event) =>
                        void changeSession(event.currentTarget.value)
                      }
                      disabled={
                        sessions.length === 0 ||
                        isRefreshingCourses ||
                        Boolean(loadingCourseCode)
                      }
                      className="bg-input-bg border-input-border text-text-body w-full rounded-md border px-3 py-2 font-normal"
                    >
                      <option value="">Choose a term</option>
                      {sessions.map((session) => (
                        <option key={session.value} value={session.value}>
                          {session.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </details>
                {sessionError && (
                  <p role="alert" className="text-error px-1 text-xs">
                    {sessionError}
                  </p>
                )}

                <details
                  open
                  className="group border-border-panel bg-surface-1 rounded-lg border px-3"
                >
                  <summary className="flex cursor-pointer list-none items-center justify-between gap-2 py-3 text-sm font-semibold [&::-webkit-details-marker]:hidden">
                    <span>Add a course</span>
                    <span className="text-text-muted text-xs font-normal">
                      {selectedCourses.length} added
                    </span>
                    <DisclosureChevron />
                  </summary>
                  <div className="border-border-panel space-y-2 border-t pt-3 pb-3">
                    <div className="flex items-center gap-2">
                      <label
                        htmlFor="scheduler-course-search"
                        className="text-sm font-semibold"
                      >
                        Search courses
                      </label>
                      <InfoTip label="About saved course information">
                        Course sections are saved and reused for seven days
                        after their first lookup to avoid repeated requests to
                        the timetable service.
                      </InfoTip>
                    </div>
                    <input
                      id="scheduler-course-search"
                      type="search"
                      value={courseSearch}
                      onChange={(event) => {
                        const value = event.currentTarget.value;
                        setCourseSearch(value);
                        setCourseResults([]);
                        setCourseError("");
                        setIsSearchingCourses(value.trim().length >= 2);
                      }}
                      placeholder="Search by course code or title"
                      disabled={!selectedSession || isRefreshingCourses}
                      className="bg-input-bg border-input-border text-text-body w-full rounded-md border px-3 py-2"
                    />
                    {isSearchingCourses && (
                      <p role="status" className="text-text-muted text-xs">
                        Searching the local course catalog…
                      </p>
                    )}
                    {courseResults.length > 0 && (
                      <ul className="border-border-panel bg-panel-bg max-h-56 divide-y overflow-y-auto rounded-md border">
                        {courseResults.map((course) => {
                          const alreadyAdded = selectedCourses.some(
                            (selected) => selected.code === course.code,
                          );
                          return (
                            <li key={course.code}>
                              <button
                                type="button"
                                disabled={
                                  alreadyAdded ||
                                  Boolean(loadingCourseCode) ||
                                  isRefreshingCourses
                                }
                                onClick={() => void addCourse(course)}
                                className="hover:bg-surface-1 flex w-full items-start justify-between gap-3 px-3 py-2 text-left text-sm disabled:opacity-50"
                              >
                                <span>
                                  <strong>{course.code}</strong>
                                  <span className="text-text-muted ml-2">
                                    {course.title}
                                  </span>
                                </span>
                                <span className="text-link shrink-0">
                                  {alreadyAdded
                                    ? "Added"
                                    : loadingCourseCode === course.code
                                      ? "Loading…"
                                      : "Add"}
                                </span>
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                    {courseSearch.trim().length >= 2 &&
                      !isSearchingCourses &&
                      courseResults.length === 0 &&
                      !courseError && (
                        <p className="text-text-muted text-xs">
                          No matching courses found.
                        </p>
                      )}
                  </div>
                </details>
                {courseError && (
                  <p role="alert" className="text-error px-1 text-xs">
                    {courseError}
                  </p>
                )}

                {isRefreshingCourses && (
                  <p role="status" className="text-text-muted px-1 text-xs">
                    Loading course sections for the selected term…
                  </p>
                )}
                {selectedCourses.map((course) => (
                  <details
                    key={course.code}
                    className="group border-border-panel bg-surface-1 rounded-lg border px-3"
                  >
                    <summary className="flex cursor-pointer list-none items-center justify-between gap-2 py-3 text-sm font-semibold [&::-webkit-details-marker]:hidden">
                      <span className="min-w-0 truncate">
                        {course.code}: {course.title}
                      </span>
                      <span className="text-text-muted shrink-0 text-xs font-normal">
                        {course.components.reduce(
                          (count, component) =>
                            count + component.sections.length,
                          0,
                        )}{" "}
                        sections
                        {course.tba_sections > 0 &&
                          ` · ${course.tba_sections} unknown times`}
                      </span>
                      <DisclosureChevron />
                    </summary>
                    <div className="border-border-panel space-y-3 border-t pt-3 pb-3">
                      <div className="flex items-center justify-between gap-2">
                        {course.description ? (
                          <InfoTip
                            label={`Course description for ${course.code}`}
                          >
                            {course.description}
                          </InfoTip>
                        ) : (
                          <span />
                        )}
                        <button
                          type="button"
                          aria-label={`Remove ${course.code}`}
                          onClick={() => removeCourse(course.code)}
                          disabled={isRefreshingCourses}
                          className="text-link hover:text-link-hover focus-visible:outline-primary shrink-0 rounded px-1 py-1 text-xs underline focus-visible:outline focus-visible:outline-2"
                        >
                          Remove course
                        </button>
                      </div>
                      <div className="space-y-2">
                        {course.components.map((component) => (
                          <details
                            key={component.key}
                            className="group border-border-panel rounded border px-2"
                          >
                            <summary className="flex cursor-pointer list-none items-center justify-between gap-2 py-2 text-xs font-semibold [&::-webkit-details-marker]:hidden">
                              <span>{component.label}</span>
                              <span className="text-text-muted font-normal">
                                {component.sections.length} sections
                              </span>
                              <DisclosureChevron />
                            </summary>
                            <ul className="border-border-panel flex flex-wrap gap-1 border-t py-2 text-xs">
                              {component.sections.map((section) => (
                                <li
                                  key={section.code}
                                  className="bg-panel-bg rounded px-1.5 py-1"
                                >
                                  <code>{section.code}</code>
                                  {section.instructors.length > 0 && (
                                    <span className="text-text-muted ml-1">
                                      · {section.instructors.join(", ")}
                                    </span>
                                  )}
                                </li>
                              ))}
                            </ul>
                          </details>
                        ))}
                      </div>
                      {course.components.length === 0 && (
                        <p className="text-warning-text text-xs">
                          No schedulable sections with known meeting information
                          were found for this term.
                        </p>
                      )}
                      {course.tba_sections > 0 && (
                        <details className="text-warning-text rounded border px-2 text-xs">
                          <summary className="focus-visible:outline-primary cursor-pointer rounded focus-visible:outline focus-visible:outline-2">
                            {course.tba_sections} section
                            {course.tba_sections === 1 ? "" : "s"} have unknown
                            meeting times
                          </summary>
                          <p className="pt-1 pb-2">
                            Sections without known meeting times are omitted
                            from schedule generation.
                          </p>
                        </details>
                      )}
                    </div>
                  </details>
                ))}
                {selectedCourses.length === 0 && !courseError && (
                  <p className="text-text-muted text-xs">
                    Search for a course and add it to see its course information
                    and sections.
                  </p>
                )}
              </div>
            ) : (
              <details
                open
                className="group border-border-panel bg-surface-1 mb-5 rounded-lg border px-3"
              >
                <summary className="cursor-pointer list-none py-3 text-sm font-semibold [&::-webkit-details-marker]:hidden">
                  <span className="flex items-center justify-between gap-2">
                    Manual course setup
                    <DisclosureChevron />
                  </span>
                </summary>
                <div className="border-border-panel space-y-3 border-t pt-3 pb-3">
                  <div className="mb-2 flex items-center gap-2">
                    <label
                      htmlFor="scheduler-data-file"
                      className="text-sm font-semibold"
                    >
                      Start from a sample
                    </label>
                    <InfoTip label="About sample schedules">
                      Sample schedules demonstrate the manual format. You can
                      edit the course and section choices below.
                    </InfoTip>
                  </div>
                  <select
                    id="scheduler-data-file"
                    value={selectedFile}
                    onChange={(event) =>
                      chooseDataFile(event.currentTarget.value)
                    }
                    disabled={!options}
                    className="bg-input-bg border-input-border text-text-body mb-4 w-full rounded-md border px-3 py-2"
                  >
                    <option value="">Choose a sample…</option>
                    {Object.keys(options?.data_files ?? {}).map((filename) => (
                      <option key={filename} value={filename}>
                        {filename}
                      </option>
                    ))}
                  </select>

                  <div className="mb-2 flex items-center gap-2">
                    <label
                      htmlFor="scheduler-course-data"
                      className="text-sm font-semibold"
                    >
                      Course and section times
                    </label>
                    <InfoTip label="About manual schedule format">
                      Enter a JSON object where each course maps to its
                      available section times. Weekday letters are M, T, W, H,
                      and F; times use 24-hour HHMM format. For example, MW0910
                      represents Monday and Wednesday from 9 to 10 a.m.
                    </InfoTip>
                  </div>
                  <textarea
                    id="scheduler-course-data"
                    value={queryText}
                    onChange={(event) =>
                      updateQueryText(event.currentTarget.value)
                    }
                    spellCheck={false}
                    rows={10}
                    placeholder={'{"CSC108H": ["M0910", "T1112"]}'}
                    className="bg-input-bg border-input-border text-text-body focus:ring-input-focus-ring mb-5 w-full rounded-md border px-3 py-2 font-mono text-sm focus:ring-2 focus:outline-none"
                  />
                </div>
              </details>
            )}

            <button
              type="button"
              onClick={clearCourses}
              className="border-border-panel text-error hover:bg-error/10 mb-4 w-full rounded-md border px-3 py-2 text-sm font-semibold"
            >
              Clear courses
            </button>

            <details className="group border-border-panel rounded-lg border px-3">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-2 py-3 text-sm font-semibold [&::-webkit-details-marker]:hidden">
                <span>Show alternatives for</span>
                <span className="text-text-muted text-xs font-normal">
                  {groupableCourses.length} selected
                </span>
                <DisclosureChevron />
              </summary>
              <div className="border-border-panel space-y-2 border-t pt-3 pb-3">
                <p className="text-text-muted text-xs">
                  Selected components can vary between schedules; others stay
                  the same.
                </p>
                {courseKeys.length > 0 ? (
                  <div className="max-h-44 space-y-1 overflow-y-auto">
                    {courseKeys.map((course) => (
                      <label
                        key={course}
                        className="text-text-secondary flex items-center gap-2 py-1 text-sm"
                      >
                        <input
                          type="checkbox"
                          checked={groupableCourses.includes(course)}
                          onChange={(event) => {
                            const checked = event.currentTarget.checked;
                            setResult(null);
                            setFocusedSections({});
                            setGroupableCourses((selected) =>
                              checked
                                ? [...selected, course]
                                : selected.filter((item) => item !== course),
                            );
                          }}
                        />
                        {courseLabels[course] ?? course}
                      </label>
                    ))}
                  </div>
                ) : (
                  <p className="text-text-muted text-xs">
                    Enter course times to choose which sections to compare.
                  </p>
                )}
              </div>
            </details>

            {options && (
              <details className="group border-border-panel rounded-lg border px-3">
                <summary className="flex cursor-pointer list-none items-center justify-between gap-2 py-3 text-sm font-semibold [&::-webkit-details-marker]:hidden">
                  <span>Engine preferences</span>
                  <span className="text-text-muted text-xs font-normal">
                    {engineEffects.length} rules
                  </span>
                  <DisclosureChevron />
                </summary>
                <div className="border-border-panel border-t">
                  <div className="flex justify-end px-3 pt-3">
                    <button
                      type="button"
                      onClick={clearEnginePreferences}
                      className="text-error hover:bg-error/10 rounded px-2 py-1 text-xs font-semibold"
                    >
                      Clear engine preferences
                    </button>
                  </div>
                  <EffectEditor
                    compact
                    title="Engine preferences"
                    description="These filters and rankings apply when you build schedules. Engine filters reduce results during the search."
                    rules={engineEffects}
                    onChange={setEngineEffects}
                    catalog={options.effect_catalog}
                    availableSections={availableEffectSections}
                  />
                </div>
              </details>
            )}

            <div className="space-y-3">
              <details className="group border-border-panel rounded-lg border px-3">
                <summary className="flex cursor-pointer list-none items-center justify-between gap-2 py-3 text-sm font-semibold [&::-webkit-details-marker]:hidden">
                  <span>Result limit</span>
                  <span className="text-text-muted text-xs font-normal">
                    {limit} options
                  </span>
                  <DisclosureChevron />
                </summary>
                <div className="border-border-panel flex items-center gap-2 border-t pt-3 pb-3">
                  <label
                    htmlFor="scheduler-result-limit"
                    className="text-sm font-semibold"
                  >
                    Maximum schedule options
                  </label>
                  <InfoTip label="About the schedule option limit">
                    This controls how many different schedule options are shown.
                    Searching for more options may take longer.
                  </InfoTip>
                  <input
                    id="scheduler-result-limit"
                    type="number"
                    min="1"
                    max="100"
                    value={limit}
                    onChange={(event) => {
                      setLimit(event.currentTarget.value);
                      setResult(null);
                      setFocusedSections({});
                    }}
                    className="bg-input-bg border-input-border text-text-body ml-auto w-24 rounded-md border px-3 py-2"
                  />
                </div>
              </details>
              <button
                type="submit"
                disabled={isBuildDisabled}
                className="from-btn-gradient-from to-btn-gradient-to rounded-lg bg-linear-to-br px-4 py-2.5 font-semibold text-white disabled:cursor-wait disabled:opacity-60"
              >
                {isBuilding ? "Finding schedules…" : "Find schedules"}
              </button>
            </div>
          </form>

          <section
            aria-live="polite"
            aria-busy={isBuilding}
            className="min-w-0"
          >
            {error && (
              <div
                role="alert"
                className="border-error bg-error/10 text-error mb-4 rounded-lg border p-4"
              >
                {error}
              </div>
            )}
            {isBuilding && (
              <p role="status" className="text-text-muted mb-4 text-sm">
                Finding matching timetables…
              </p>
            )}
            {result ? (
              <>
                {result.truncated && (
                  <p
                    role="alert"
                    className="border-warning-border bg-warning-bg text-warning-text mb-4 rounded-lg border p-3 text-sm"
                  >
                    Search reached a safety limit. These results may be
                    incomplete; remove courses or narrow the section choices for
                    a more complete search.
                  </p>
                )}
                {visibleGroups.length === 0 ? (
                  <div className="border-border-panel bg-panel-bg rounded-xl border p-6">
                    {result.groups.length === 0
                      ? "No conflict-free schedules match these course sections."
                      : "No returned schedules match the live preferences. Adjust or clear those rules."}
                  </div>
                ) : (
                  visibleGroups.map((group) => (
                    <ScheduleGroupCard
                      key={group.index}
                      group={group}
                      groupableCourses={result.groupable_courses}
                      courseHues={courseHues}
                      sectionCells={result.section_cells}
                      courseLabels={courseLabels}
                      rankingRules={result.ranking_rules}
                      engineFilterRules={result.engine_filter_rules ?? []}
                      effectMetrics={options?.effect_catalog.metrics ?? []}
                      liveRanked={liveEffects.some(
                        (rule) => rule.action === "rank",
                      )}
                      focusedSections={focusedSections[group.index] ?? {}}
                      onFocusChange={updateFocusedSection}
                      onFocusVariant={focusScheduleVariant}
                      slotMinutes={result.slot_minutes}
                    />
                  ))
                )}
              </>
            ) : (
              !error &&
              !isBuilding && (
                <div className="border-border-panel bg-panel-bg text-text-muted rounded-xl border p-8 text-center">
                  Choose a sample or enter course section times, then build your
                  schedules.
                </div>
              )
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
