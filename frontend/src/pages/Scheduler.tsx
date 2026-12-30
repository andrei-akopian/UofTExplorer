import { useEffect, useState, type FormEvent } from "react";

type SchedulerOptions = {
  data_files: Record<string, Record<string, string[]>>;
  postprocess: { name: string; label: string }[];
};

type ScheduleResult = {
  index: number;
  assignment: { course: string; section: string }[];
  days: string[];
  rows: { hour: string; cells: string[][] }[];
  scores: (number | string | boolean)[];
};

type ScheduleGroup = {
  index: number;
  common_assignment: { course: string; section: string }[];
  variants: ScheduleResult[];
};

type SolveResponse = {
  count: number;
  schedule_count: number;
  groupable_courses: string[];
  groups: ScheduleGroup[];
};

function parseCourseKeys(queryText: string): string[] | null {
  try {
    const query: unknown = JSON.parse(queryText);
    if (query && typeof query === "object" && !Array.isArray(query)) {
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

function getVariantLabel(
  variant: ScheduleResult,
  groupableCourses: string[],
): string {
  const assignments = variant.assignment
    .filter(({ course }) => groupableCourses.includes(course))
    .map(({ course, section }) => `${course} ${section || "(no meeting)"}`);
  return assignments.length > 0 ? assignments.join(", ") : "Same sections";
}

async function responseError(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: string };
    return body.error ?? `Request failed (${response.status}).`;
  } catch {
    return `Request failed (${response.status}).`;
  }
}

export default function Scheduler() {
  const [options, setOptions] = useState<SchedulerOptions | null>(null);
  const [selectedFile, setSelectedFile] = useState("");
  const [queryText, setQueryText] = useState("");
  const [groupableCourses, setGroupableCourses] = useState<string[]>([]);
  const [selectedPostprocess, setSelectedPostprocess] = useState<string[]>([]);
  const [limit, setLimit] = useState("24");
  const [result, setResult] = useState<SolveResponse | null>(null);
  const [selectedVariants, setSelectedVariants] = useState<
    Record<number, number>
  >({});
  const [error, setError] = useState("");
  const [isBuilding, setIsBuilding] = useState(false);
  const courseKeys = parseCourseKeys(queryText) ?? [];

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

  const buildSchedules = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError("");
    setResult(null);
    setSelectedVariants({});

    let query: unknown;
    try {
      query = JSON.parse(queryText);
    } catch {
      setError("Course data must be valid JSON.");
      return;
    }

    setIsBuilding(true);
    try {
      const response = await fetch("/api/scheduler/solve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query,
          postprocess: selectedPostprocess,
          limit: Number(limit),
          group_by: groupableCourses,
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
    setSelectedFile(filename);
    setResult(null);
    if (options) {
      const query = options.data_files[filename];
      setQueryText(JSON.stringify(query, null, 2));
      setGroupableCourses(getDefaultGroupableCourses(Object.keys(query)));
    }
  };

  const updateQueryText = (value: string) => {
    setQueryText(value);
    setResult(null);
    setSelectedVariants({});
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
            <label
              htmlFor="scheduler-data-file"
              className="mb-2 block text-sm font-semibold"
            >
              Sample course data
            </label>
            <select
              id="scheduler-data-file"
              value={selectedFile}
              onChange={(event) => chooseDataFile(event.currentTarget.value)}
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
              onChange={(event) => updateQueryText(event.currentTarget.value)}
              spellCheck={false}
              rows={18}
              placeholder={'{"CSC108H": ["M0910", "T1112"]}'}
              className="bg-input-bg border-input-border text-text-body focus:ring-input-focus-ring mb-5 w-full rounded-md border px-3 py-2 font-mono text-sm focus:ring-2 focus:outline-none"
            />
            <p className="text-text-muted mb-5 text-xs leading-relaxed">
              Use weekday letters M, T, W, H, F followed by 24-hour start/end
              times. For example, <code>MW0910</code> means 9–10 AM on Monday
              and Wednesday.
            </p>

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
                          setSelectedVariants({});
                          setGroupableCourses((selected) =>
                            checked
                              ? [...selected, course]
                              : selected.filter((item) => item !== course),
                          );
                        }}
                      />
                      {course}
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
              {options?.postprocess.map(({ name, label }) => (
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
                  onChange={(event) => setLimit(event.currentTarget.value)}
                  className="bg-input-bg border-input-border text-text-body mt-1 block w-28 rounded-md border px-3 py-2"
                />
              </label>
              <button
                type="submit"
                disabled={isBuilding || !options}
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
                {result.groups.length === 0 ? (
                  <div className="border-border-panel bg-panel-bg rounded-xl border p-6">
                    No conflict-free schedules match these course sections.
                  </div>
                ) : (
                  result.groups.map((group) => {
                    const selectedVariantIndex =
                      selectedVariants[group.index] ?? 0;
                    const selectedVariant =
                      group.variants[selectedVariantIndex] ?? group.variants[0];
                    const variantCourses = result.groupable_courses;

                    return (
                    <article
                      key={group.index}
                      className="border-border-panel bg-panel-bg shadow-card mb-5 overflow-hidden rounded-xl border"
                    >
                      <div className="border-border-panel flex flex-col gap-3 border-b p-4">
                        <div className="flex flex-wrap items-baseline justify-between gap-2">
                          <h2 className="font-semibold">
                            Schedule group {group.index}
                          </h2>
                          {group.variants.length > 1 && (
                            <label className="text-text-muted flex items-center gap-2 text-sm">
                              Variant
                              <select
                                value={selectedVariantIndex}
                                onChange={(event) => {
                                  const variantIndex = Number(
                                    event.currentTarget.value,
                                  );
                                  setSelectedVariants((selected) => ({
                                    ...selected,
                                    [group.index]: variantIndex,
                                  }));
                                }}
                                className="bg-input-bg border-input-border text-text-body max-w-72 rounded-md border px-2 py-1"
                              >
                                {group.variants.map((variant, index) => (
                                  <option key={index} value={index}>
                                    {index + 1}.{" "}
                                    {getVariantLabel(variant, variantCourses)}
                                  </option>
                                ))}
                              </select>
                            </label>
                          )}
                          {selectedVariant.scores.length > 0 && (
                            <p className="text-text-muted text-sm">
                              Scores: {selectedVariant.scores.join(" / ")}
                            </p>
                          )}
                        </div>
                        <div className="flex flex-wrap gap-2">
                          {group.common_assignment.map(
                            ({ course, section }) => (
                            <span
                              key={course}
                              className="border-input-border bg-surface-1 rounded-md border px-2 py-1 text-xs"
                            >
                              <strong>{course}</strong> {section}
                            </span>
                            ),
                          )}
                          {group.common_assignment.length === 0 && (
                            <span className="text-text-muted text-xs">
                              No fixed course sections in this group
                            </span>
                          )}
                        </div>
                        {variantCourses.length > 0 && (
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-text-muted text-xs">
                              Grouped choices:
                            </span>
                            {selectedVariant.assignment
                              .filter(({ course }) =>
                                variantCourses.includes(course),
                              )
                              .map(({ course, section }) => (
                                <span
                                  key={course}
                                  className="border-input-border rounded-md border px-2 py-1 text-xs"
                                >
                                  <strong>{course}</strong>{" "}
                                  {section || "(no meeting)"}
                                </span>
                              ))}
                            {group.variants.length > 1 && (
                              <span className="text-text-muted text-xs">
                                {selectedVariantIndex + 1} of{" "}
                                {group.variants.length} variants
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                      <div className="overflow-x-auto">
                        <table className="w-full min-w-[44rem] table-fixed border-collapse text-center text-xs">
                          <thead className="bg-surface-1 text-text-secondary">
                            <tr>
                              <th className="w-16 px-2 py-3">Time</th>
                              {selectedVariant.days.map((day) => (
                                <th key={day} className="px-2 py-3">
                                  {day}
                                </th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            {selectedVariant.rows.map((row) => (
                              <tr key={row.hour}>
                                <th className="border-border-panel text-text-muted border-t px-2 py-2 font-medium">
                                  {row.hour}
                                </th>
                                {row.cells.map((courses, dayIndex) => (
                                  <td
                                    key={selectedVariant.days[dayIndex]}
                                    className={`border-border-panel border-t px-2 py-2 ${courses.length ? "bg-badge-bg text-badge-text font-semibold" : ""}`}
                                  >
                                    {courses.join(", ")}
                                  </td>
                                ))}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </article>
                    );
                  })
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
