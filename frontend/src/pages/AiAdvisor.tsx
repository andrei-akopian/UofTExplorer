import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import GraphVis2D from "../components/graph/GraphVis2D";
import HelpMenu, { helpTemplateAiAdvisor } from "../components/HelpMenu";
import MarkdownMessage from "../components/advisor/MarkdownMessage";
import {
  fetchAgentStatus,
  fetchGraphData,
  sendAgentChat,
} from "../lib/api";
import type {
  AgentChatMessage,
  AgentGraphPreview,
  AgentStatus,
  GraphData,
  GraphNode,
  PathExplorerState,
} from "../types";

const EMPTY_GRAPH: GraphData = { nodes: [], edges: [] };

const STARTER_PROMPTS = [
  {
    title: "Optimal Path (SAT Solver)",
    prompt:
      "What is the shortest path to take CSC373H1 if I have completed CSC108H1, MAT135H1, and MAT136H1?",
  },
  {
    title: "Unlocked Next Courses",
    prompt:
      "Which CSC courses am I immediately eligible to take after completing CSC148H1 and CSC165H1?",
  },
  {
    title: "Prerequisite Graph Analysis",
    prompt:
      "Show me the prerequisite graph for MAT237Y1 and explain the main pathways into it.",
  },
  {
    title: "Filtered Course Discovery",
    prompt:
      "Find 200-level Breadth 2 courses that are CR/NCR eligible and have no prerequisites.",
  },
];

function buildPathExplorerUrl(state: PathExplorerState): string {
  const params = new URLSearchParams();
  params.set("tool", state.tool);
  if (state.completed.length > 0) {
    params.set("completed", state.completed.join(","));
  }
  if (state.desired.length > 0) {
    params.set("desired", state.desired.join(","));
  }
  if (state.avoided.length > 0) {
    params.set("avoided", state.avoided.join(","));
  }
  return `/path-explorer?${params.toString()}`;
}

function createId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

export default function AiAdvisor() {
  const [status, setStatus] = useState<AgentStatus | null>(null);
  const [messages, setMessages] = useState<AgentChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);

  const [activePreview, setActivePreview] = useState<AgentGraphPreview | null>(
    null,
  );
  const [previewLoading, setPreviewLoading] = useState(false);
  const [selectedNode, setSelectedNode] = useState<GraphNode | null>(null);
  const [mobileTab, setMobileTab] = useState<"chat" | "graph">("chat");

  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    fetchAgentStatus()
      .then(setStatus)
      .catch(() => {
        setStatus({ configured: false, model: "gemini-3.5-flash-lite" });
      });
  }, []);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, sending]);

  const activeGraphData = useMemo<GraphData>(
    () => activePreview?.graph_data ?? EMPTY_GRAPH,
    [activePreview],
  );

  const activeCourseCount = useMemo(() => {
    return activeGraphData.nodes.filter(
      (n) => n.label !== "AND" && n.label !== "OR",
    ).length;
  }, [activeGraphData]);

  const handleLoadCoursePreview = useCallback(async (courseCode: string) => {
    setPreviewLoading(true);
    setSelectedNode(null);
    try {
      const graphData = await fetchGraphData(courseCode);
      const courseCount = graphData.nodes.filter(
        (n) => n.label !== "AND" && n.label !== "OR",
      ).length;
      setActivePreview({
        title: `${graphData.curr_query?.code || courseCode}: ${graphData.curr_query?.name || ""}`,
        subtitle: `Prerequisite graph (${courseCount} course${courseCount === 1 ? "" : "s"})`,
        source_tool: "course_click",
        graph_data: graphData,
        open_in_graph_query: courseCode,
      });
      setMobileTab("graph");
    } catch (err) {
      console.error("Failed to load course preview:", err);
    } finally {
      setPreviewLoading(false);
    }
  }, []);

  const handleSend = useCallback(
    async (promptOverride?: string) => {
      const trimmed = (promptOverride ?? input).trim();
      if (!trimmed || sending) return;

      const userMsg: AgentChatMessage = {
        id: createId(),
        role: "user",
        content: trimmed,
      };

      const nextMessages = [...messages, userMsg];
      setMessages(nextMessages);
      if (!promptOverride) {
        setInput("");
        if (textareaRef.current) {
          textareaRef.current.style.height = "auto";
        }
      }
      setSending(true);

      try {
        const apiPayload = nextMessages
          .filter((m) => !m.error)
          .map((m) => ({ role: m.role, content: m.content }));
        const response = await sendAgentChat(apiPayload);

        const assistantMsg: AgentChatMessage = {
          id: createId(),
          role: "assistant",
          content: response.reply,
          tool_calls: response.tool_calls,
          graph_preview: response.graph_preview,
        };

        setMessages((prev) => [...prev, assistantMsg]);
        if (response.model) {
          setStatus((prev) => ({
            configured: true,
            model: response.model || prev?.model || "gemini-3.5-flash-lite",
          }));
        }
        if (response.graph_preview) {
          setSelectedNode(null);
          setActivePreview(response.graph_preview);
        }
      } catch (err) {
        const errorMessage =
          err instanceof Error
            ? err.message
            : "Something went wrong while contacting the AI Advisor.";
        setMessages((prev) => [
          ...prev,
          {
            id: createId(),
            role: "assistant",
            content: errorMessage,
            error: true,
          },
        ]);
      } finally {
        setSending(false);
      }
    },
    [input, messages, sending],
  );

  const handleNewChat = useCallback(() => {
    setMessages([]);
    setActivePreview(null);
    setSelectedNode(null);
    setInput("");
  }, []);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  return (
    <div className="bg-page-bg text-text-body relative flex h-full w-full flex-col overflow-hidden font-sans lg:flex-row">
      {/* Mobile Chat / Graph Switcher */}
      <div className="border-border-panel bg-panel-bg z-40 flex shrink-0 items-center justify-between gap-2 border-b px-3 py-2 lg:hidden">
        <div className="bg-surface-2 flex rounded-lg p-0.5 text-xs font-medium">
          <button
            type="button"
            onClick={() => setMobileTab("chat")}
            className={`cursor-pointer rounded-md px-3 py-1 transition-colors ${
              mobileTab === "chat"
                ? "bg-panel-bg text-text-body shadow-sm"
                : "text-text-muted"
            }`}
          >
            Chat
          </button>
          <button
            type="button"
            onClick={() => setMobileTab("graph")}
            className={`flex cursor-pointer items-center gap-1.5 rounded-md px-3 py-1 transition-colors ${
              mobileTab === "graph"
                ? "bg-panel-bg text-text-body shadow-sm"
                : "text-text-muted"
            }`}
          >
            <span>Graph Preview</span>
            {activePreview && (
              <span className="bg-primary inline-block h-1.5 w-1.5 rounded-full" />
            )}
          </button>
        </div>
        <HelpMenu>{helpTemplateAiAdvisor}</HelpMenu>
      </div>

      {/* Left Pane: AI Advisor Chat */}
      <section
        className={`border-border-panel bg-surface-1 flex min-h-0 flex-1 flex-col lg:w-[46%] lg:max-w-2xl lg:flex-none lg:border-r ${
          mobileTab === "chat" ? "flex" : "hidden lg:flex"
        }`}
      >
        {/* Chat Header */}
        <header className="border-border-panel bg-panel-bg flex shrink-0 items-center justify-between gap-3 border-b px-4 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="from-btn-gradient-from to-btn-gradient-to flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-linear-to-br text-white shadow-sm">
              <svg
                xmlns="http://www.w3.org/2000/svg"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                className="h-4 w-4"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M9.813 15.904 9 18.75l-.813-2.846a4.5 4.5 0 0 0-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 0 0 3.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 0 0 3.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 0 0-3.09 3.09ZM18.259 8.715 18 9.75l-.259-1.035a3.375 3.375 0 0 0-2.455-2.456L14.25 6l1.036-.259a3.375 3.375 0 0 0 2.455-2.456L18 2.25l.259 1.035a3.375 3.375 0 0 0 2.456 2.456L21.75 6l-1.035.259a3.375 3.375 0 0 0-2.456 2.456Z"
                />
              </svg>
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h1 className="text-text-body truncate text-sm font-semibold">
                  AI Advisor
                </h1>
                {status && (
                  <span
                    className="bg-badge-bg text-badge-text inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 font-mono text-[0.7rem] font-medium"
                    title={
                      status.configured
                        ? `Connected via Gemini API (${status.model})`
                        : "GEMINI_API_KEY not set in backend .env"
                    }
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        status.configured ? "bg-success" : "bg-warning-border"
                      }`}
                    />
                    {status.model}
                  </span>
                )}
              </div>
              <p className="text-text-muted truncate text-xs">
                Runs live UofT graph queries & Path Explorer SAT solver
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={handleNewChat}
            disabled={messages.length === 0 && !activePreview}
            className="border-border-card bg-panel-bg text-text-body hover:bg-surface-2 shrink-0 cursor-pointer rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50"
          >
            New Chat
          </button>
        </header>

        {/* Missing API Key Banner */}
        {status && !status.configured && (
          <div className="border-warning-border bg-warning-bg text-warning-text mx-4 mt-3 rounded-xl border px-3.5 py-2.5 text-xs leading-relaxed">
            <strong className="font-semibold">Gemini API key required:</strong>{" "}
            Copy <code className="font-mono">.env.example</code> to{" "}
            <code className="font-mono">.env</code> in the project root, set{" "}
            <code className="font-mono">GEMINI_API_KEY</code>, and restart the
            Flask server.
          </div>
        )}

        {/* Message List */}
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
          {messages.length === 0 ? (
            <div className="mx-auto flex max-w-lg flex-col gap-5 py-4">
              <div className="text-center">
                <h2 className="font-display text-text-body text-xl font-medium">
                  Ask UofT Explorer
                </h2>
                <p className="text-text-muted mt-1.5 text-sm">
                  Ask anything about Arts & Science courses, prerequisites,
                  programs, unlocked courses, or optimal paths — the advisor
                  queries the live course graph and visualizes results on the
                  right.
                </p>
              </div>

              <div className="grid grid-cols-1 gap-2.5">
                {STARTER_PROMPTS.map((item) => (
                  <button
                    key={item.title}
                    type="button"
                    onClick={() => handleSend(item.prompt)}
                    disabled={sending}
                    className="border-border-card bg-panel-bg hover:bg-surface-2 shadow-card cursor-pointer rounded-xl border p-3.5 text-left transition-all hover:shadow-sm disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    <div className="text-primary text-xs font-semibold">
                      {item.title}
                    </div>
                    <div className="text-text-body mt-1 text-sm leading-snug">
                      {item.prompt}
                    </div>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              {messages.map((msg) => (
                <div
                  key={msg.id}
                  className={`flex flex-col ${
                    msg.role === "user" ? "items-end" : "items-start"
                  }`}
                >
                  {msg.role === "user" ? (
                    <div className="from-btn-gradient-from to-btn-gradient-to max-w-[88%] rounded-2xl rounded-br-sm bg-linear-to-br px-4 py-2.5 text-sm leading-relaxed text-white shadow-sm">
                      {msg.content}
                    </div>
                  ) : (
                    <div
                      className={`w-full max-w-[96%] rounded-2xl rounded-bl-sm border px-4 py-3 shadow-sm ${
                        msg.error
                          ? "border-error/40 bg-error/10 text-error"
                          : "border-border-panel bg-panel-bg text-text-body"
                      }`}
                    >
                      {/* Tool Call Trace */}
                      {msg.tool_calls && msg.tool_calls.length > 0 && (
                        <details className="border-border-card bg-surface-1 mb-3 rounded-lg border px-3 py-2 text-xs">
                          <summary className="text-text-muted flex cursor-pointer list-none items-center justify-between gap-2 font-medium select-none [&::-webkit-details-marker]:hidden">
                            <span className="flex items-center gap-1.5">
                              <svg
                                xmlns="http://www.w3.org/2000/svg"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2"
                                className="text-primary h-3.5 w-3.5 shrink-0"
                              >
                                <path
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                  d="M11.42 15.17 17.25 21A2.652 2.652 0 0 0 21 17.25l-5.877-5.877M11.42 15.17l2.496-3.03c.317-.384.74-.626 1.208-.766M11.42 15.17l-4.655 5.653a2.548 2.548 0 1 1-3.586-3.586l6.837-5.63m5.108-.233c.55-.164 1.163-.188 1.743-.14a4.5 4.5 0 0 0 4.486-6.336l-3.276 3.277a3.004 3.004 0 0 1-2.25-2.25l3.276-3.276a4.5 4.5 0 0 0-6.336 4.486c.091 1.076-.071 2.264-.904 2.95l-.102.085"
                                />
                              </svg>
                              <span>
                                Ran {msg.tool_calls.length} internal{" "}
                                {msg.tool_calls.length === 1
                                  ? "query"
                                  : "queries"}
                              </span>
                            </span>
                            <span className="text-text-subtle text-[0.7rem]">
                              Details
                            </span>
                          </summary>
                          <ul className="border-border-card mt-2 space-y-1.5 border-t pt-2">
                            {msg.tool_calls.map((tc, idx) => (
                              <li
                                key={`${msg.id}-tc-${idx}`}
                                className="flex flex-col gap-0.5"
                              >
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="bg-badge-bg text-badge-text rounded px-1.5 py-0.5 font-mono text-[0.68rem] font-semibold">
                                    {tc.label}
                                  </span>
                                  <span className="text-text-body">
                                    {tc.summary}
                                  </span>
                                </div>
                                {tc.args && Object.keys(tc.args).length > 0 && (
                                  <code className="text-text-subtle block truncate font-mono text-[0.68rem]">
                                    {JSON.stringify(tc.args)}
                                  </code>
                                )}
                              </li>
                            ))}
                          </ul>
                        </details>
                      )}

                      <MarkdownMessage
                        content={msg.content}
                        onCourseClick={handleLoadCoursePreview}
                      />

                      {/* Button to focus this message's graph preview */}
                      {msg.graph_preview && (
                        <div className="border-border-card mt-3 flex flex-wrap items-center gap-2 border-t pt-2.5">
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedNode(null);
                              setActivePreview(msg.graph_preview ?? null);
                              setMobileTab("graph");
                            }}
                            className="border-border-card bg-surface-1 text-text-body hover:bg-surface-2 inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors"
                          >
                            <svg
                              xmlns="http://www.w3.org/2000/svg"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2"
                              className="text-primary h-3.5 w-3.5"
                            >
                              <circle cx="6" cy="6" r="2.5" />
                              <circle cx="18" cy="6" r="2.5" />
                              <circle cx="12" cy="18" r="2.5" />
                              <path d="M8 7.5 11 15.5M16 7.5 13 15.5M8.5 6h7" />
                            </svg>
                            Show Graph: {msg.graph_preview.title}
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ))}

              {sending && (
                <div className="flex items-start">
                  <div className="border-border-panel bg-panel-bg text-text-muted flex items-center gap-2.5 rounded-2xl rounded-bl-sm border px-4 py-3 text-sm shadow-sm">
                    <span className="border-primary h-4 w-4 animate-spin rounded-full border-2 border-t-transparent" />
                    <span>Querying course graph & Path Explorer...</span>
                  </div>
                </div>
              )}
              <div ref={messagesEndRef} />
            </div>
          )}
        </div>

        {/* Chat Input Composer */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            handleSend();
          }}
          className="border-border-panel bg-panel-bg shrink-0 border-t p-3"
        >
          <div className="border-input-border bg-input-bg focus-within:border-input-focus-border focus-within:ring-input-focus-ring flex items-end gap-2 rounded-xl border p-2 transition-shadow focus-within:ring-2">
            <textarea
              ref={textareaRef}
              rows={1}
              value={input}
              onChange={(e) => {
                setInput(e.target.value);
                e.target.style.height = "auto";
                e.target.style.height = `${Math.min(e.target.scrollHeight, 140)}px`;
              }}
              onKeyDown={handleKeyDown}
              placeholder="Ask about prerequisites, optimal paths, unlocked courses, or programs..."
              className="text-text-body placeholder:text-text-muted max-h-36 min-h-9 flex-1 resize-none bg-transparent px-1.5 py-1 text-sm focus:outline-none"
              disabled={sending}
            />
            <button
              type="submit"
              disabled={sending || !input.trim()}
              className="from-btn-gradient-from to-btn-gradient-to inline-flex h-9 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-linear-to-br px-3.5 text-sm font-medium text-white transition-all hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <span>Send</span>
              <svg
                xmlns="http://www.w3.org/2000/svg"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                className="h-3.5 w-3.5"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M6 12 3.269 3.125A59.769 59.769 0 0 1 21.485 12 59.768 59.768 0 0 1 3.27 20.875L5.999 12Zm0 0h7.5"
                />
              </svg>
            </button>
          </div>
          <div className="text-text-subtle mt-1.5 flex items-center justify-between px-1 text-[0.7rem]">
            <span>Press Enter to send, Shift+Enter for a new line</span>
            <span>Click any course code to inspect its graph</span>
          </div>
        </form>
      </section>

      {/* Right Pane: Live Interactive 2D Graph Preview */}
      <section
        className={`relative min-h-0 flex-1 flex-col overflow-hidden ${
          mobileTab === "graph" ? "flex" : "hidden lg:flex"
        }`}
      >
        {/* Graph Preview Header */}
        <header className="border-border-panel bg-panel-bg z-20 flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h2 className="text-text-body truncate text-sm font-semibold">
                {activePreview ? activePreview.title : "Live Graph Preview"}
              </h2>
              {activeCourseCount > 0 && (
                <span className="bg-badge-bg text-badge-text shrink-0 rounded-full px-2 py-0.5 text-xs font-medium">
                  {activeCourseCount}{" "}
                  {activeCourseCount === 1 ? "course" : "courses"}
                </span>
              )}
            </div>
            <p className="text-text-muted truncate text-xs">
              {activePreview
                ? activePreview.subtitle
                : "Interactive 2D graphs from advisor queries will appear here"}
            </p>
          </div>

          <div className="flex items-center gap-2">
            {activePreview?.open_in_graph_query && (
              <Link
                to={`/graph/2d?search=${encodeURIComponent(activePreview.open_in_graph_query)}`}
                className="border-border-card bg-surface-1 text-text-body hover:bg-surface-2 rounded-md border px-2.5 py-1.5 text-xs font-medium no-underline transition-colors"
              >
                Open in 2D Graph
              </Link>
            )}
            {activePreview?.path_explorer_state && (
              <Link
                to={buildPathExplorerUrl(activePreview.path_explorer_state)}
                className="from-btn-gradient-from to-btn-gradient-to rounded-md bg-linear-to-br px-2.5 py-1.5 text-xs font-medium text-white! no-underline transition-all hover:brightness-105"
              >
                Open in Path Explorer
              </Link>
            )}
            <div className="hidden lg:block">
              <HelpMenu>{helpTemplateAiAdvisor}</HelpMenu>
            </div>
          </div>
        </header>

        {/* Large-graph notice banner */}
        {activePreview?.too_large_note && (
          <div className="border-warning-border bg-warning-bg text-warning-text z-20 border-b px-4 py-2 text-xs">
            {activePreview.too_large_note}
          </div>
        )}

        {/* Graph Canvas Container */}
        <div className="relative min-h-0 flex-1">
          <GraphVis2D
            graphData={activeGraphData}
            loading={previewLoading}
            setLoading={setPreviewLoading}
            onNodeClickCallback={(node) => {
              if (node.label !== "AND" && node.label !== "OR") {
                setSelectedNode(node);
              }
            }}
          />

          {/* Empty state overlay when no graph is loaded */}
          {activeGraphData.nodes.length === 0 && !previewLoading && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6">
              <div className="border-border-panel bg-panel-bg/90 shadow-card pointer-events-auto max-w-md rounded-2xl border p-6 text-center backdrop-blur-sm">
                <div className="bg-badge-bg text-primary mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-full">
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    className="h-6 w-6"
                  >
                    <circle cx="5" cy="12" r="2.5" />
                    <circle cx="19" cy="6" r="2.5" />
                    <circle cx="19" cy="18" r="2.5" />
                    <path d="M7.3 11 16.7 7M7.3 13 16.7 17" />
                  </svg>
                </div>
                <h3 className="text-text-body text-base font-semibold">
                  Interactive Course Graph
                </h3>
                <p className="text-text-muted mt-1.5 text-sm leading-relaxed">
                  When the AI Advisor runs a prerequisite query, program lookup,
                  or Path Explorer solve, the resulting course graph renders
                  here automatically.
                </p>
                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  {["CSC373H1", "MAT237Y1", "STA257H1"].map((code) => (
                    <button
                      key={code}
                      type="button"
                      onClick={() => handleLoadCoursePreview(code)}
                      className="border-border-card bg-surface-1 text-text-body hover:bg-surface-2 cursor-pointer rounded-md border px-2.5 py-1 font-mono text-xs font-medium transition-colors"
                    >
                      Preview {code}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* Selected Node Floating Inspector */}
          {selectedNode && (
            <div className="border-border-card bg-panel-bg shadow-dropdown absolute bottom-4 left-4 z-30 flex max-h-[55%] w-[min(22rem,calc(100%-2rem))] flex-col overflow-hidden rounded-xl border backdrop-blur-sm">
              <div className="border-border-card flex items-center justify-between gap-2 border-b px-3.5 py-2.5">
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    className="inline-block h-3.5 w-3.5 shrink-0 rounded-full border border-black/20"
                    style={{ backgroundColor: selectedNode.color ?? "#A0B9DB" }}
                  />
                  <span className="text-text-body truncate font-mono text-sm font-semibold">
                    {selectedNode.code || selectedNode.label}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedNode(null)}
                  className="text-text-muted hover:text-text-body cursor-pointer rounded p-0.5"
                  aria-label="Close course details"
                >
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    className="h-4 w-4"
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                    strokeWidth={2}
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      d="M6 18L18 6M6 6l12 12"
                    />
                  </svg>
                </button>
              </div>
              <div className="flex flex-1 flex-col gap-2 overflow-y-auto px-3.5 py-3 text-xs">
                {selectedNode.title && (
                  <div className="text-text-body text-sm font-medium">
                    {selectedNode.title}
                  </div>
                )}
                {selectedNode.description && (
                  <p className="text-text-muted leading-relaxed">
                    {selectedNode.description}
                  </p>
                )}
                {selectedNode.prerequisites && (
                  <div>
                    <span className="text-text-muted font-semibold uppercase">
                      Prerequisites:{" "}
                    </span>
                    <span className="font-mono">
                      {selectedNode.prerequisites}
                    </span>
                  </div>
                )}
                {selectedNode.corequisites && (
                  <div>
                    <span className="text-text-muted font-semibold uppercase">
                      Corequisites:{" "}
                    </span>
                    <span className="font-mono">
                      {selectedNode.corequisites}
                    </span>
                  </div>
                )}
                {selectedNode.exclusions && (
                  <div>
                    <span className="text-text-muted font-semibold uppercase">
                      Exclusions:{" "}
                    </span>
                    <span className="font-mono">{selectedNode.exclusions}</span>
                  </div>
                )}
                {selectedNode.breadth && (
                  <div>
                    <span className="text-text-muted font-semibold uppercase">
                      Breadth:{" "}
                    </span>
                    <span>{selectedNode.breadth}</span>
                  </div>
                )}
              </div>
              <div className="border-border-card bg-surface-1 flex items-center gap-2 border-t px-3.5 py-2">
                <button
                  type="button"
                  onClick={() => {
                    const code = selectedNode.code || selectedNode.label;
                    setMobileTab("chat");
                    handleSend(
                      `Tell me about ${code} and what courses it unlocks.`,
                    );
                  }}
                  disabled={sending}
                  className="from-btn-gradient-from to-btn-gradient-to flex-1 cursor-pointer rounded-md bg-linear-to-br px-2.5 py-1.5 text-xs font-medium text-white hover:brightness-105 disabled:opacity-50"
                >
                  Ask Advisor
                </button>
                <Link
                  to={`/graph/2d?search=${encodeURIComponent(selectedNode.code || selectedNode.label)}`}
                  className="border-border-card bg-panel-bg text-text-body hover:bg-surface-2 rounded-md border px-2.5 py-1.5 text-xs font-medium no-underline"
                >
                  2D Graph
                </Link>
              </div>
            </div>
          )}

          {/* Subtle Graph Legend */}
          {activeCourseCount > 0 && (
            <div className="border-border-card bg-panel-bg/90 text-text-muted pointer-events-none absolute right-3 bottom-3 z-20 hidden items-center gap-3 rounded-lg border px-3 py-1.5 text-[0.7rem] shadow-sm backdrop-blur-sm sm:flex">
              <span className="flex items-center gap-1.5">
                <span
                  className="inline-block h-2.5 w-2.5 rounded-full"
                  style={{ backgroundColor: "#77ba79" }}
                />
                Recommended / Unlocked
              </span>
              <span className="flex items-center gap-1.5">
                <span
                  className="inline-block h-2.5 w-2.5 rounded-full"
                  style={{ backgroundColor: "#e8745a" }}
                />
                Target / Queried
              </span>
              <span>Click node for details</span>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
