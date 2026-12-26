/**
 * Type definitions for API responses and data structures
 */

export interface GraphNode {
  id: string;
  label: string;
  code?: string;
  depth?: number;
  x?: number;
  y?: number;
  targetRadius?: number;
  size: number;
  color: string;
  department?: string;
  breadthRequirements?: string[];
  font?: { size: number };
  [key: string]: any;
}

export interface GraphEdge {
  from: string;
  to: string;
  [key: string]: any;
}

export interface GraphData {
  nodes: GraphNode[];
  edges: GraphEdge[];
  search?: string;
  curr_query?: QueryInfo;
  should_open_course_panel?: boolean;
  [key: string]: any;
}

export interface DirectionNode {
  id: string;
  targets: DirectionNode[];
  [key: string]: any;
}

export interface QueryInfo {
  type: "course" | "program" | "department" | "all" | "";
  code: string;
  name: string;
}

export interface CourseInfo {
  id: string;
  code: string;
  name: string;
  description?: string;
  prerequisites?: string[];
  corequisites?: string[];
  exclusions?: string[];
  breadth?: string;
  crNcr?: boolean;
  [key: string]: any;
}

export interface SearchResult {
  id: string;
  label: string;
  code?: string;
  type?: "course" | "program" | "department";
  prerequisites?: string;
}

export interface GlobalStats {
  [key: string]: number | string | boolean;
}

export interface PathFinderRequest {
  completed: string[];
  desired: string[];
  avoided: string[];
}

export interface PathFinderResponse {
  graph_data: GraphData;
  solution: string[];
  [key: string]: any;
}

export interface FilterOptions {
  crNcr: string[];
  departments: string[];
  breadthRequirements: string[];
}

export interface AgentStatus {
  configured: boolean;
  model: string;
}

export interface AgentToolCall {
  name: string;
  label: string;
  args: Record<string, any>;
  summary: string;
}

export interface PathExplorerState {
  tool: "pathfind" | "postreqs";
  completed: string[];
  desired: string[];
  avoided: string[];
}

export interface AgentGraphPreview {
  title: string;
  subtitle: string;
  source_tool: string;
  graph_data: GraphData | null;
  open_in_graph_query?: string | null;
  path_explorer_state?: PathExplorerState | null;
  too_large_note?: string | null;
}

export interface AgentChatResponse {
  reply: string;
  model: string;
  tool_calls: AgentToolCall[];
  graph_preview: AgentGraphPreview | null;
}

export interface AgentChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  tool_calls?: AgentToolCall[];
  graph_preview?: AgentGraphPreview | null;
  error?: boolean;
}
