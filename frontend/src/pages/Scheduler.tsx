import {
  useEffect,
  useState,
  type CSSProperties,
  type FormEvent,
} from "react";

type SchedulerOptions = {
  data_files: Record<string, Record<string, string[]>>;
  postprocess: { name: string; label: string }[];
};

type ScheduleResult = {
  index: number;
  assignment: { course: string; section: string }[];
  scores: (number | string | boolean)[];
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
  return courseKeys.filter((course) =>
    /(?:T|TUT|TUTORIAL)$/i.test(course),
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

type FocusedSections = Record<string, string>;
type FocusChange = (
  groupIndex: number,
  course: string,
  section: string | null,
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
            (next) =>
              next.day === position.day && next.slot === slot + 1,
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
    positions.some((position) => position.slot === slot && position.day === day) &&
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
    positions.some((position) => position.slot === slot && position.day === day) &&
    !positions.some(
      (position) => position.slot === slot + 1 && position.day === day,
    )
  );
}

function ScheduleGroupCard({
  group,
  groupableCourses,
  courseHues,
  sectionCells,
  courseLabels,
  focusedSections,
  onFocusChange,
  slotMinutes,
}: {
  group: ScheduleGroup;
  groupableCourses: string[];
  courseHues: Record<string, number>;
  sectionCells: SectionCells;
  courseLabels: Record<string, string>;
  focusedSections: FocusedSections;
  onFocusChange: FocusChange;
  slotMinutes: number;
}) {
  const matchingVariants = group.variants.filter((variant) =>
    Object.entries(focusedSections).every(([course, section]) =>
      variant.assignment.some(
        (assignment) =>
          assignment.course === course && assignment.section === section,
      ),
    ),
  );
  const representative = matchingVariants[0] ?? group.variants[0];
  const visibleVariants =
    matchingVariants.length > 0 ? matchingVariants : [representative];
  const choicesByCourse = new Map<string, Set<string>>();

  matchingVariants.forEach((variant) => {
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
  const fixedAssignments = [
    ...group.common_assignment,
    ...resolvedAssignments,
  ];
  const rows = getScheduleRows(
    visibleVariants,
    representative,
    sectionCells,
    slotMinutes,
  );
  const minRowHeight =
    slotMinutes === 60
      ? MIN_HOURLY_ROW_HEIGHT
      : MIN_TEN_MINUTE_ROW_HEIGHT;
  const maxRowHeight =
    slotMinutes === 60
      ? MAX_HOURLY_ROW_HEIGHT
      : MAX_TEN_MINUTE_ROW_HEIGHT;
  const rowHeight = Math.min(
    maxRowHeight,
    Math.max(
      minRowHeight,
      TARGET_TIMETABLE_HEIGHT / rows.length,
    ),
  );

  const ghostBlocks = new Map<string, Map<string, GhostChoice>>();
  visibleVariants.forEach((variant) => {
    variant.assignment.forEach(({ course, section }) => {
      if (!varyingCourses.includes(course)) {
        return;
      }
      sectionCells[course]?.[section]?.forEach(({ slot, day }) => {
        const cellKey = `${slot}-${day}`;
        const choices = ghostBlocks.get(cellKey) ?? new Map<string, GhostChoice>();
        choices.set(JSON.stringify([course, section]), { course, section });
        ghostBlocks.set(cellKey, choices);
      });
    });
  });

  return (
    <article className="border-border-panel bg-panel-bg shadow-card mb-5 overflow-hidden rounded-xl border">
      <div className="border-border-panel flex flex-col gap-3 border-b p-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="font-semibold">Schedule group {group.index}</h2>
          <span className="text-text-muted text-sm">
            {matchingVariants.length} matching schedule
            {matchingVariants.length === 1 ? "" : "s"}
          </span>
          {representative.scores.length > 0 && (
            <p className="text-text-muted text-sm">
              Best-ranked score: {representative.scores.join(" / ")}
            </p>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          {fixedAssignments.map(({ course, section }) => {
            const isFocused = Object.hasOwn(focusedSections, course);
            return (
              <span
                key={course}
                style={getCourseStyle(course, courseHues)}
                className={`scheduler-course-block border-input-border rounded-md border px-2 py-1 text-xs ${
                  isFocused ? "border-primary ring-1 ring-primary" : ""
                }`}
              >
                <strong>{courseLabels[course] ?? course}</strong>{" "}
                {section || "(no meeting)"}
                {isFocused && (
                  <span className="text-primary ml-1 font-semibold">
                    Focused
                  </span>
                )}
              </span>
            );
          })}
          {fixedAssignments.length === 0 && (
            <span className="text-text-muted text-xs">
              No fixed course sections in this group
            </span>
          )}
        </div>
        {(varyingCourses.length > 0 ||
          Object.keys(focusedSections).length > 0) && (
          <div className="flex flex-wrap items-center gap-3">
            {varyingCourses.map((course) => {
              const currentSection = focusedSections[course];
              const selectValue =
                currentSection === undefined
                  ? ANY_SECTION
                  : currentSection || EMPTY_SECTION;
              return (
                <label
                  key={course}
                  className="text-text-muted flex items-center gap-2 text-xs"
                >
                  Focus {courseLabels[course] ?? course}
                  <select
                    aria-label={`Focus ${courseLabels[course] ?? course}`}
                    value={selectValue}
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
                    className="bg-input-bg border-input-border text-text-body max-w-56 rounded-md border px-2 py-1.5"
                  >
                    <option value={ANY_SECTION}>Any section</option>
                    {[...(choicesByCourse.get(course) ?? [])].map(
                      (section) => (
                        <option
                          key={section || EMPTY_SECTION}
                          value={section || EMPTY_SECTION}
                        >
                          {section || "(no meeting)"}
                        </option>
                      ),
                    )}
                  </select>
                </label>
              );
            })}
            {Object.keys(focusedSections).length > 0 && (
              <button
                type="button"
                onClick={() => onFocusChange(group.index, "", null)}
                className="text-link hover:text-link-hover text-xs underline"
              >
                Clear focus
              </button>
            )}
          </div>
        )}
        {varyingCourses.length > 0 && (
          <p className="text-text-muted text-xs">
            Faint blocks are alternatives. Click a block or choose among
            overlapping sections to focus; other components remain open.
          </p>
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
            {rows.map((row) => (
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
                    ...(ghostBlocks.get(`${row.slot}-${dayIndex}`)?.values() ??
                      []),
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
                          const isStart = row.starts[dayIndex].includes(course);
                          const isEnd = row.ends[dayIndex].includes(course);
                          const isFocused = Object.hasOwn(
                            focusedSections,
                            course,
                          );
                          return isFocused ? (
                            <button
                              key={course}
                              type="button"
                              title={`${courseLabels[course] ?? course} is focused; click to unfocus`}
                              aria-label={`Unfocus ${courseLabels[course] ?? course} section ${focusedSections[course] || "with no meeting"}`}
                              onClick={() =>
                                onFocusChange(group.index, course, null)
                              }
                              style={getCourseStyle(course, courseHues)}
                              className={`scheduler-course-block flex min-h-0 flex-1 items-center justify-center border-x-2 border-primary px-1 py-0 text-center text-[0.55rem] leading-[0.55rem] font-semibold hover:opacity-75 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary ${
                                isStart ? "rounded-t border-t-2" : ""
                              } ${isEnd ? "rounded-b border-b-2" : ""}`}
                            >
                              {isStart ? (
                                <>
                                  {courseLabels[course] ?? course}
                                  <span className="ml-1">Focused</span>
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
                              {isStart ? courseLabels[course] ?? course : null}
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
                          const groupClass = `scheduler-course-block flex min-h-0 flex-1 items-center justify-center border-x border-dashed border-input-border px-1 py-0 text-center text-[0.55rem] leading-[0.55rem] opacity-55 hover:opacity-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary ${
                            isStart ? "rounded-t border-t" : ""
                          } ${isEnd ? "rounded-b border-b" : ""}`;

                          if (sections.length > 1) {
                            if (!isStart) {
                              return (
                                <span
                                  key={course}
                                  title={`${sections.length} sections overlap in this time block`}
                                  style={getCourseStyle(course, courseHues)}
                                  className={groupClass}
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
                                  {sections.length} section choices
                                </option>
                                {sections.map((section) => (
                                  <option
                                    key={section || EMPTY_SECTION}
                                    value={section || EMPTY_SECTION}
                                  >
                                    {section || "(no meeting)"}
                                  </option>
                                ))}
                              </select>
                            );
                          }

                          const section = sections[0];
                          return (
                            <button
                              key={course}
                              type="button"
                              title={`Focus ${courseLabels[course] ?? course} on ${section || "no meeting"}`}
                              aria-label={`Focus ${courseLabels[course] ?? course} on ${section || "no meeting"}`}
                              onClick={() =>
                                onFocusChange(group.index, course, section)
                              }
                              style={getCourseStyle(course, courseHues)}
                              className={`${groupClass} border-dashed`}
                            >
                              {isStart ? (
                                <span className="block whitespace-nowrap font-semibold">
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
            ))}
          </tbody>
        </table>
      </div>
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
  const [selectedPostprocess, setSelectedPostprocess] = useState<string[]>([]);
  const [limit, setLimit] = useState("24");
  const [result, setResult] = useState<SolveResponse | null>(null);
  const [focusedSections, setFocusedSections] = useState<
    Record<number, FocusedSections>
  >({});
  const [error, setError] = useState("");
  const [isBuilding, setIsBuilding] = useState(false);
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
        const firstFile = Object.keys(data.data_files)[0];
        setOptions(data);
        if (firstFile) {
          const firstQuery = data.data_files[firstFile];
          setSelectedFile(firstFile);
          setQueryText(JSON.stringify(firstQuery, null, 2));
          setGroupableCourses(
            getDefaultGroupableCourses(Object.keys(firstQuery)),
          );
        }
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
        setSelectedSession(data.sessions[0]?.value ?? "");
      } catch (loadError) {
        if (!controller.signal.aborted) {
          setSessionError(
            loadError instanceof Error
              ? loadError.message
              : "Could not load timetable sessions.",
          );
        }
      }
    };
    void loadSessions();
    return () => controller.abort();
  }, []);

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
        const response = await fetch(
          `/api/scheduler/search?${params}`,
          { signal: controller.signal },
        );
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
      const offerings = await loadCourseOfferings(
        course.code,
        selectedSession,
      );
      if (offerings.components.length === 0) {
        throw new Error(
          `${course.code} has no sections with schedulable meeting times in this session.`,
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
    } catch (refreshError) {
      setSelectedCourses([]);
      setGroupableCourses([]);
      setCourseError(
        refreshError instanceof Error
          ? `${refreshError.message} Re-add courses for the selected session.`
          : "Could not refresh course sections for the selected session.",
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
    setSelectedCourses(remainingCourses);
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
        setError("Choose a timetable session and add at least one course.");
        return;
      }
      const courseQuery = createCourseQuery(selectedCourses);
      if (Object.keys(courseQuery).length === 0) {
        setError("The selected courses have no schedulable section groups.");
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
          postprocess: selectedPostprocess.filter(
            (name) =>
              inputMode === "json" ||
              !["filter_out_evening_CSC236G", "filter_in_asif_MAT237Y"].includes(
                name,
              ),
          ),
          limit: Number(limit),
          group_by: groupableCourses.filter((course) =>
            queryKeys.includes(course),
          ),
        }),
      });
      if (!response.ok) {
        throw new Error(await responseError(response));
      }
      setResult((await response.json()) as SolveResponse);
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

  const updateQueryText = (value: string) => {
    setQueryText(value);
    setResult(null);
    setFocusedSections({});
    const nextKeys = parseCourseKeys(value);
    if (nextKeys) {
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
      setSelectedPostprocess((selected) =>
        selected.filter(
          (name) =>
            !["filter_out_evening_CSC236G", "filter_in_asif_MAT237Y"].includes(
              name,
            ),
        ),
      );
    } else {
      const keys = parseCourseKeys(queryText) ?? [];
      setGroupableCourses(getDefaultGroupableCourses(keys));
    }
  };
  const postprocessOptions =
    options?.postprocess.filter(
      ({ name }) =>
        inputMode === "json" ||
        !["filter_out_evening_CSC236G", "filter_in_asif_MAT237Y"].includes(
          name,
        ),
    ) ?? [];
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

  return (
    <div className="bg-page-bg text-text-body min-h-full px-4 py-6 font-sans sm:px-6">
      <div className="mx-auto max-w-7xl">
        <header className="mb-6">
          <p className="text-text-muted mb-1 text-sm font-semibold uppercase tracking-wider">
            Course planning
          </p>
          <h1 className="text-3xl font-semibold">Scheduler</h1>
          <p className="text-text-muted mt-2">
            Find conflict-free weekly schedules from course meeting times.
          </p>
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
                Sample / JSON
              </button>
            </div>

            {inputMode === "courses" ? (
              <div className="mb-5 space-y-4">
                <label
                  htmlFor="scheduler-session"
                  className="block text-sm font-semibold"
                >
                  Timetable session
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
                    className="bg-input-bg border-input-border text-text-body mt-1 w-full rounded-md border px-3 py-2 font-normal"
                  >
                    {sessions.map((session) => (
                      <option key={session.value} value={session.value}>
                        {session.label}
                      </option>
                    ))}
                  </select>
                  <span className="text-text-muted mt-1 block text-xs font-normal">
                    Schedules one session at a time; full-year planning is not
                    enabled yet.
                  </span>
                </label>
                {sessionError && (
                  <p role="alert" className="text-error text-xs">
                    {sessionError}
                  </p>
                )}

                <div>
                  <label
                    htmlFor="scheduler-course-search"
                    className="mb-2 block text-sm font-semibold"
                  >
                    Add a course
                  </label>
                  <p className="text-text-muted mb-2 text-xs">
                    Section data is saved by the backend and reused for seven
                    days after its first lookup.
                  </p>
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
                    <p role="status" className="text-text-muted mt-2 text-xs">
                      Searching the local course catalog…
                    </p>
                  )}
                  {courseResults.length > 0 && (
                    <ul className="border-border-panel bg-panel-bg mt-2 max-h-56 divide-y overflow-y-auto rounded-md border">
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
                      <p className="text-text-muted mt-2 text-xs">
                        No matching courses found.
                      </p>
                    )}
                  {courseError && (
                    <p role="alert" className="text-error mt-2 text-xs">
                      {courseError}
                    </p>
                  )}
                </div>

                {isRefreshingCourses && (
                  <p role="status" className="text-text-muted text-xs">
                    Loading course sections for the selected session…
                  </p>
                )}
                {selectedCourses.map((course) => (
                  <article
                    key={course.code}
                    className="border-border-panel bg-surface-1 rounded-lg border p-3"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <h2 className="text-sm font-semibold">
                          {course.code}: {course.title}
                        </h2>
                        <p className="text-text-muted mt-1 max-h-20 overflow-y-auto text-xs leading-relaxed">
                          {course.description}
                        </p>
                      </div>
                      <button
                        type="button"
                        aria-label={`Remove ${course.code}`}
                        onClick={() => removeCourse(course.code)}
                        disabled={isRefreshingCourses}
                        className="text-link hover:text-link-hover shrink-0 text-xs underline"
                      >
                        Remove
                      </button>
                    </div>
                    <div className="mt-3 space-y-2">
                      {course.components.map((component) => (
                        <div key={component.key} className="text-xs">
                          <span className="font-semibold">
                            {component.label}
                          </span>
                          <span className="text-text-muted ml-2">
                            {component.sections.length} sections:
                          </span>
                          <span className="ml-1 inline-flex flex-wrap gap-1">
                            {component.sections.map((section) => (
                              <code
                                key={section.code}
                                className="bg-panel-bg rounded px-1 py-0.5"
                                title={
                                  section.instructors.length > 0
                                    ? `Instructor: ${section.instructors.join(", ")}`
                                    : undefined
                                }
                              >
                                {section.code}
                              </code>
                            ))}
                          </span>
                        </div>
                      ))}
                    </div>
                    {course.components.length === 0 && (
                      <p className="text-warning-text mt-2 text-xs">
                        No schedulable sections with known meeting information
                        were found for this session.
                      </p>
                    )}
                    {course.tba_sections > 0 && (
                      <p className="text-warning-text mt-2 text-xs">
                        {course.tba_sections} TBA section
                        {course.tba_sections === 1 ? "" : "s"} omitted because
                        their meeting times are unknown.
                      </p>
                    )}
                  </article>
                ))}
                {selectedCourses.length === 0 && !courseError && (
                  <p className="text-text-muted text-xs">
                    Search for a course and add it to see its course
                    information and sections.
                  </p>
                )}
              </div>
            ) : (
              <>
                <label
                  htmlFor="scheduler-data-file"
                  className="mb-2 block text-sm font-semibold"
                >
                  Sample course data
                </label>
                <select
                  id="scheduler-data-file"
                  value={selectedFile}
                  onChange={(event) =>
                    chooseDataFile(event.currentTarget.value)
                  }
                  disabled={!options}
                  className="bg-input-bg border-input-border text-text-body mb-4 w-full rounded-md border px-3 py-2"
                >
                  {Object.keys(options?.data_files ?? {}).map((filename) => (
                    <option key={filename} value={filename}>
                      {filename}
                    </option>
                  ))}
                </select>

                <label
                  htmlFor="scheduler-course-data"
                  className="mb-2 block text-sm font-semibold"
                >
                  Course section times (JSON)
                </label>
                <textarea
                  id="scheduler-course-data"
                  value={queryText}
                  onChange={(event) =>
                    updateQueryText(event.currentTarget.value)
                  }
                  spellCheck={false}
                  rows={18}
                  placeholder={'{"CSC108H": ["M0910", "T1112"]}'}
                  className="bg-input-bg border-input-border text-text-body focus:ring-input-focus-ring mb-5 w-full rounded-md border px-3 py-2 font-mono text-sm focus:ring-2 focus:outline-none"
                />
                <p className="text-text-muted mb-5 text-xs leading-relaxed">
                  Use weekday letters M, T, W, H, F followed by 24-hour
                  start/end times. For example, <code>MW0910</code> means
                  9–10 AM on Monday and Wednesday.
                </p>
              </>
            )}

            <fieldset className="border-border-panel mb-5 border-t pt-4">
              <legend className="mb-2 text-sm font-semibold">
                Group variations for
              </legend>
              <p className="text-text-muted mb-2 text-xs leading-relaxed">
                Selected components may use different sections within one
                group. All other course sections stay the same. Tutorial-like
                keys are preselected; adjust these choices as needed.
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
                  Enter valid course JSON to choose groupable components.
                </p>
              )}
            </fieldset>

            <fieldset className="border-border-panel mb-5 border-t pt-4">
              <legend className="mb-2 text-sm font-semibold">
                Schedule preferences
              </legend>
              {postprocessOptions.map(({ name, label }) => (
                <label
                  key={name}
                  className="text-text-secondary flex items-center gap-2 py-1.5 text-sm"
                >
                  <input
                    type="checkbox"
                    checked={selectedPostprocess.includes(name)}
                    onChange={(event) => {
                      const checked = event.currentTarget.checked;
                      setResult(null);
                      setFocusedSections({});
                      setSelectedPostprocess((selected) =>
                        checked
                          ? [...selected, name]
                          : selected.filter((item) => item !== name),
                      );
                    }}
                  />
                  {label}
                </label>
              ))}
            </fieldset>

            <div className="flex items-end justify-between gap-3">
              <label
                htmlFor="scheduler-result-limit"
                className="text-text-muted text-sm"
              >
                Maximum groups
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
                  className="bg-input-bg border-input-border text-text-body mt-1 block w-28 rounded-md border px-3 py-2"
                />
              </label>
              <button
                type="submit"
                disabled={isBuildDisabled}
                className="from-btn-gradient-from to-btn-gradient-to rounded-lg bg-linear-to-br px-4 py-2.5 font-semibold text-white disabled:cursor-wait disabled:opacity-60"
              >
                {isBuilding ? "Building…" : "Build schedules"}
              </button>
            </div>
          </form>

          <section aria-live="polite" aria-busy={isBuilding} className="min-w-0">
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
                Finding and ranking schedules…
              </p>
            )}
            {result ? (
              <>
                <p className="text-text-muted mb-4 text-sm">
                  {result.count} schedule group
                  {result.count === 1 ? "" : "s"} from {result.schedule_count}{" "}
                  schedule{result.schedule_count === 1 ? "" : "s"}
                  {result.count > result.groups.length
                    ? `; showing ${result.groups.length} groups`
                    : ""}
                  .
                </p>
                {result.truncated && (
                  <p
                    role="alert"
                    className="border-warning-border bg-warning-bg text-warning-text mb-4 rounded-lg border p-3 text-sm"
                  >
                    Search reached the 10,000-schedule safety limit. These
                    groups may be incomplete; remove courses or narrow the
                    section choices for complete results.
                  </p>
                )}
                {result.groups.length === 0 ? (
                  <div className="border-border-panel bg-panel-bg rounded-xl border p-6">
                    No conflict-free schedules match these course sections.
                  </div>
                ) : (
                  result.groups.map((group) => (
                    <ScheduleGroupCard
                      key={group.index}
                      group={group}
                      groupableCourses={result.groupable_courses}
                      courseHues={courseHues}
                      sectionCells={result.section_cells}
                      courseLabels={courseLabels}
                      focusedSections={focusedSections[group.index] ?? {}}
                      onFocusChange={updateFocusedSection}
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
