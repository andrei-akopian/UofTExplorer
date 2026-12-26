import React from "react";

interface MarkdownMessageProps {
  content: string;
  onCourseClick?: (courseCode: string) => void;
}

const COURSE_CODE_PATTERN = /\b([A-Z]{3}\d{3}[HY]\d)\b/g;

function renderTextWithCourseCodes(
  text: string,
  keyPrefix: string,
  onCourseClick?: (courseCode: string) => void,
): React.ReactNode[] {
  if (!onCourseClick) return [text];

  const parts: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  COURSE_CODE_PATTERN.lastIndex = 0;

  while ((match = COURSE_CODE_PATTERN.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    const code = match[1];
    parts.push(
      <button
        key={`${keyPrefix}-course-${match.index}`}
        type="button"
        onClick={() => onCourseClick(code)}
        title={`Load ${code} in graph preview`}
        className="bg-badge-bg text-badge-text hover:bg-primary hover:text-white mx-0.5 inline-flex cursor-pointer items-center rounded px-1.5 py-0.5 font-mono text-[0.82em] font-semibold transition-colors"
      >
        {code}
      </button>,
    );
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }

  return parts.length > 0 ? parts : [text];
}

function renderInline(
  text: string,
  keyPrefix: string,
  onCourseClick?: (courseCode: string) => void,
): React.ReactNode[] {
  // Tokenize inline code, links, bold, and italic safely
  const tokenRegex =
    /(`[^`]+`|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|\*\*([^*]+)\*\*|\*([^*]+)\*)/g;
  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(
        ...renderTextWithCourseCodes(
          text.slice(lastIndex, match.index),
          `${keyPrefix}-t-${idx}`,
          onCourseClick,
        ),
      );
    }

    const full = match[0];
    if (full.startsWith("`") && full.endsWith("`")) {
      const codeContent = full.slice(1, -1);
      if (/^[A-Z]{3}\d{3}[HY]\d$/.test(codeContent) && onCourseClick) {
        nodes.push(
          <button
            key={`${keyPrefix}-c-${idx}`}
            type="button"
            onClick={() => onCourseClick(codeContent)}
            title={`Load ${codeContent} in graph preview`}
            className="bg-badge-bg text-badge-text hover:bg-primary hover:text-white mx-0.5 inline-flex cursor-pointer items-center rounded px-1.5 py-0.5 font-mono text-[0.82em] font-semibold transition-colors"
          >
            {codeContent}
          </button>,
        );
      } else {
        nodes.push(
          <code
            key={`${keyPrefix}-ic-${idx}`}
            className="bg-code-bg text-text-code rounded px-1.5 py-0.5 font-mono text-[0.84em]"
          >
            {codeContent}
          </code>,
        );
      }
    } else if (match[2] && match[3]) {
      nodes.push(
        <a
          key={`${keyPrefix}-a-${idx}`}
          href={match[3]}
          target="_blank"
          rel="noreferrer"
          className="text-link hover:text-link-hover underline"
        >
          {match[2]}
        </a>,
      );
    } else if (match[4]) {
      nodes.push(
        <strong key={`${keyPrefix}-b-${idx}`} className="font-semibold">
          {renderTextWithCourseCodes(
            match[4],
            `${keyPrefix}-bt-${idx}`,
            onCourseClick,
          )}
        </strong>,
      );
    } else if (match[5]) {
      nodes.push(
        <em key={`${keyPrefix}-i-${idx}`}>
          {renderTextWithCourseCodes(
            match[5],
            `${keyPrefix}-it-${idx}`,
            onCourseClick,
          )}
        </em>,
      );
    }

    lastIndex = match.index + full.length;
    idx += 1;
  }

  if (lastIndex < text.length) {
    nodes.push(
      ...renderTextWithCourseCodes(
        text.slice(lastIndex),
        `${keyPrefix}-end`,
        onCourseClick,
      ),
    );
  }

  return nodes;
}

export default function MarkdownMessage({
  content,
  onCourseClick,
}: MarkdownMessageProps) {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const blocks: React.ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    if (line.trim().startsWith("```")) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i += 1;
      }
      i += 1; // skip closing fence
      blocks.push(
        <pre
          key={`pre-${i}`}
          className="bg-code-bg text-text-code border-border-card my-2 overflow-x-auto rounded-lg border p-3 font-mono text-xs"
        >
          <code>{codeLines.join("\n")}</code>
        </pre>,
      );
      continue;
    }

    // Blank line
    if (line.trim() === "") {
      i += 1;
      continue;
    }

    // Headings
    const headingMatch = line.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const headingText = headingMatch[2];
      const headingClass =
        level === 1
          ? "mt-3 mb-1.5 text-base font-bold"
          : level === 2
            ? "mt-3 mb-1 text-[0.95rem] font-semibold"
            : "mt-2.5 mb-1 text-sm font-semibold";
      blocks.push(
        <div key={`h-${i}`} className={headingClass}>
          {renderInline(headingText, `h-${i}`, onCourseClick)}
        </div>,
      );
      i += 1;
      continue;
    }

    // Unordered list
    if (/^\s*[-*•]\s+/.test(line)) {
      const items: React.ReactNode[] = [];
      const startIdx = i;
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
        const itemText = lines[i].replace(/^\s*[-*•]\s+/, "");
        items.push(
          <li key={`ul-${i}`} className="leading-relaxed">
            {renderInline(itemText, `ul-${i}`, onCourseClick)}
          </li>,
        );
        i += 1;
      }
      blocks.push(
        <ul key={`ul-block-${startIdx}`} className="my-1.5 list-disc space-y-1 pl-5">
          {items}
        </ul>,
      );
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: React.ReactNode[] = [];
      const startIdx = i;
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const itemText = lines[i].replace(/^\s*\d+\.\s+/, "");
        items.push(
          <li key={`ol-${i}`} className="leading-relaxed">
            {renderInline(itemText, `ol-${i}`, onCourseClick)}
          </li>,
        );
        i += 1;
      }
      blocks.push(
        <ol
          key={`ol-block-${startIdx}`}
          className="my-1.5 list-decimal space-y-1 pl-5"
        >
          {items}
        </ol>,
      );
      continue;
    }

    // Paragraph (combine consecutive non-empty plain lines)
    const paraLines: string[] = [];
    const startIdx = i;
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !lines[i].trim().startsWith("```") &&
      !/^(#{1,3})\s+/.test(lines[i]) &&
      !/^\s*[-*•]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    blocks.push(
      <p key={`p-${startIdx}`} className="my-1.5 leading-relaxed first:mt-0 last:mb-0">
        {renderInline(paraLines.join(" "), `p-${startIdx}`, onCourseClick)}
      </p>,
    );
  }

  return <div className="text-sm break-words">{blocks}</div>;
}
