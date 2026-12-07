import { useMemo } from "react";
import type { CSSProperties, RefObject } from "react";
import { twMerge } from "tailwind-merge";
import {
  parseMarkdown,
  type MarkdownAlign,
  type MarkdownBlock,
  type MarkdownInline,
} from "../utils/markdown.ts";
import type { Component } from "../utils/types.ts";

interface MarkdownPreviewProps {
  content: string;
  isDay: boolean;
  fontClass: string;
  fontSize: string;
  letterSpacing: number;
  scrollRef?: RefObject<HTMLDivElement>;
}

function renderInlines(inlines: MarkdownInline[], isDay: boolean, keyPrefix: string): React.ReactNode[] {
  return inlines.map((node, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (node.type) {
      case "text":
        return <span key={key}>{node.value}</span>;
      case "bold":
        return (
          <strong key={key} className="font-semibold">
            {renderInlines(node.children, isDay, key)}
          </strong>
        );
      case "italic":
        return (
          <em key={key} className="italic">
            {renderInlines(node.children, isDay, key)}
          </em>
        );
      case "bold_italic":
        return (
          <strong key={key} className="font-semibold italic">
            {renderInlines(node.children, isDay, key)}
          </strong>
        );
      case "strikethrough":
        return (
          <del key={key} className="line-through opacity-75">
            {renderInlines(node.children, isDay, key)}
          </del>
        );
      case "code":
        return (
          <code
            key={key}
            className={twMerge(
              "px-1.5 py-0.5 rounded text-[0.88em] font-mono",
              isDay ? "bg-gray-200/80 text-gray-900" : "bg-zinc-800 text-zinc-100"
            )}
          >
            {node.value}
          </code>
        );
      case "link":
        return (
          <a
            key={key}
            href={node.url}
            target="_blank"
            rel="noopener noreferrer"
            className={twMerge(
              "underline underline-offset-2 transition-colors",
              isDay
                ? "text-sky-600 hover:text-sky-700"
                : "text-sky-400 hover:text-sky-300"
            )}
          >
            {renderInlines(node.label, isDay, key)}
          </a>
        );
    }
  });
}

function alignClass(align: MarkdownAlign): string {
  if (align === "center") return "text-center";
  if (align === "right") return "text-right";
  return "text-left";
}

function renderBlock(block: MarkdownBlock, isDay: boolean, key: string): React.ReactNode {
  switch (block.type) {
    case "heading": {
      const sizeClasses: Record<1 | 2 | 3 | 4 | 5 | 6, string> = {
        1: "text-[1.85em] font-bold mt-6 mb-3 leading-tight",
        2: "text-[1.5em] font-bold mt-5 mb-2.5 leading-snug",
        3: "text-[1.25em] font-semibold mt-4 mb-2 leading-snug",
        4: "text-[1.1em] font-semibold mt-3.5 mb-1.5",
        5: "text-[1em] font-semibold mt-3 mb-1",
        6: "text-[0.92em] font-semibold uppercase tracking-wide mt-3 mb-1 opacity-80",
      };
      const Tag = `h${block.level}` as const;
      return (
        <Tag
          key={key}
          className={twMerge(
            sizeClasses[block.level],
            block.level <= 2 && (isDay ? "border-b border-gray-200 pb-1.5" : "border-b border-zinc-800 pb-1.5")
          )}
        >
          {renderInlines(block.inlines, isDay, key)}
        </Tag>
      );
    }

    case "paragraph":
      return (
        <p key={key} className="my-3 leading-[1.8]">
          {renderInlines(block.inlines, isDay, key)}
        </p>
      );

    case "code_block":
      return (
        <pre
          key={key}
          className={twMerge(
            "my-4 p-4 rounded-lg overflow-x-auto text-[0.88em] leading-relaxed font-mono border",
            isDay
              ? "bg-gray-100 border-gray-200 text-gray-900"
              : "bg-zinc-900/90 border-zinc-800 text-zinc-100"
          )}
        >
          <code>{block.code}</code>
        </pre>
      );

    case "blockquote":
      return (
        <blockquote
          key={key}
          className={twMerge(
            "my-4 pl-4 border-l-4 italic",
            isDay
              ? "border-gray-300 text-gray-600"
              : "border-zinc-600 text-zinc-400"
          )}
        >
          {block.blocks.map((child, idx) => renderBlock(child, isDay, `${key}-bq-${idx}`))}
        </blockquote>
      );

    case "list": {
      const ListTag = block.ordered ? "ol" : "ul";
      return (
        <ListTag
          key={key}
          start={block.ordered ? block.start : undefined}
          className={twMerge(
            "my-3 pl-6 space-y-1.5",
            block.ordered ? "list-decimal" : "list-disc"
          )}
        >
          {block.items.map((item, idx) => (
            <li key={`${key}-li-${idx}`} className="leading-[1.75]">
              {renderInlines(item.inlines, isDay, `${key}-li-${idx}`)}
              {item.children?.map((child, cIdx) =>
                renderBlock(child, isDay, `${key}-li-${idx}-c-${cIdx}`)
              )}
            </li>
          ))}
        </ListTag>
      );
    }

    case "table":
      return (
        <div key={key} className="my-4 overflow-x-auto">
          <table
            className={twMerge(
              "w-full border-collapse text-[0.92em]",
              isDay ? "border-gray-300" : "border-zinc-700"
            )}
          >
            <thead>
              <tr className={isDay ? "bg-gray-100" : "bg-zinc-800/80"}>
                {block.headers.map((cell, cIdx) => (
                  <th
                    key={`${key}-th-${cIdx}`}
                    className={twMerge(
                      "px-3 py-2 font-semibold border",
                      isDay ? "border-gray-300" : "border-zinc-700",
                      alignClass(block.alignments[cIdx] ?? null)
                    )}
                  >
                    {renderInlines(cell, isDay, `${key}-th-${cIdx}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rIdx) => (
                <tr
                  key={`${key}-tr-${rIdx}`}
                  className={
                    rIdx % 2 === 1
                      ? isDay
                        ? "bg-gray-50/70"
                        : "bg-zinc-900/40"
                      : undefined
                  }
                >
                  {block.headers.map((_, cIdx) => (
                    <td
                      key={`${key}-td-${rIdx}-${cIdx}`}
                      className={twMerge(
                        "px-3 py-2 border",
                        isDay ? "border-gray-300" : "border-zinc-700",
                        alignClass(block.alignments[cIdx] ?? null)
                      )}
                    >
                      {renderInlines(row[cIdx] ?? [], isDay, `${key}-td-${rIdx}-${cIdx}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );

    case "hr":
      return (
        <hr
          key={key}
          className={twMerge(
            "my-6 border-0 border-t",
            isDay ? "border-gray-300" : "border-zinc-700"
          )}
        />
      );
  }
}

export default function MarkdownPreview({
  content,
  isDay,
  fontClass,
  fontSize,
  letterSpacing,
  scrollRef,
}: MarkdownPreviewProps): Component {
  const blocks = useMemo(() => parseMarkdown(content), [content]);

  const containerStyle: CSSProperties = {
    boxSizing: "border-box",
    height: "100vh",
    maxHeight: "100vh",
    fontSize,
    letterSpacing: letterSpacing === 0 ? "normal" : `${letterSpacing}px`,
    paddingTop: "70px",
    paddingBottom: "50vh",
    paddingLeft: "clamp(1.5rem, calc(50% - 374px), 50%)",
    paddingRight: "clamp(1.5rem, calc(50% - 374px), 50%)",
    overflowX: "hidden",
    overflowY: "auto",
  };

  return (
    <div
      ref={scrollRef}
      data-testid="markdown-preview"
      className={twMerge(
        "w-full h-screen select-text",
        isDay ? "text-gray-800" : "text-gray-200",
        fontClass
      )}
      style={containerStyle}
    >
      {blocks.length === 0 ? (
        <p className="opacity-40 italic">Documento vacío</p>
      ) : (
        blocks.map((block, idx) => renderBlock(block, isDay, `md-${idx}`))
      )}
    </div>
  );
}
