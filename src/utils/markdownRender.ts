import { createElement, Fragment, type ReactNode } from "react";
import { twMerge } from "tailwind-merge";
import type {
  MarkdownAlign,
  MarkdownBlock,
  MarkdownInline,
} from "./markdown.ts";
import type { Component } from "./types.ts";

function renderInlines(
  inlines: MarkdownInline[],
  isDay: boolean,
  keyPrefix: string,
  onWikiLinkClick?: (target: string) => void
): ReactNode[] {
  return inlines.map((node, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (node.type) {
      case "text":
        return createElement("span", { key }, node.value);
      case "bold":
        return createElement(
          "strong",
          { key, className: "font-semibold" },
          renderInlines(node.children, isDay, key, onWikiLinkClick)
        );
      case "italic":
        return createElement(
          "em",
          { key, className: "italic" },
          renderInlines(node.children, isDay, key, onWikiLinkClick)
        );
      case "bold_italic":
        return createElement(
          "strong",
          { key, className: "font-semibold italic" },
          renderInlines(node.children, isDay, key, onWikiLinkClick)
        );
      case "strikethrough":
        return createElement(
          "del",
          { key, className: "line-through opacity-75" },
          renderInlines(node.children, isDay, key, onWikiLinkClick)
        );
      case "code":
        return createElement(
          "code",
          {
            key,
            className: twMerge(
              "px-1.5 py-0.5 rounded text-[0.88em] font-mono",
              isDay ? "bg-gray-200/80 text-gray-900" : "bg-zinc-800 text-zinc-100"
            ),
          },
          node.value
        );
      case "link":
        return createElement(
          "a",
          {
            key,
            href: node.url,
            target: "_blank",
            rel: "noopener noreferrer",
            className: twMerge(
              "underline underline-offset-2 transition-colors",
              isDay
                ? "text-sky-600 hover:text-sky-700"
                : "text-sky-400 hover:text-sky-300"
            ),
          },
          renderInlines(node.label, isDay, key, onWikiLinkClick)
        );
      case "wiki_link": {
        const linkClass = twMerge(
          "inline underline underline-offset-2 decoration-dotted transition-colors rounded-sm",
          isDay
            ? "text-accent-text hover:text-sky-700"
            : "text-sky-400 hover:text-sky-300"
        );
        if (!onWikiLinkClick) {
          return createElement("span", { key, className: linkClass }, node.label);
        }
        return createElement(
          "button",
          {
            key,
            type: "button",
            onClick: () => onWikiLinkClick(node.target),
            title: node.target,
            className: twMerge(
              linkClass,
              "cursor-pointer bg-transparent border-0 p-0 font-inherit text-inherit focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            ),
          },
          node.label
        );
      }
    }
  });
}

function alignClass(align: MarkdownAlign): string {
  if (align === "center") return "text-center";
  if (align === "right") return "text-right";
  return "text-left";
}

function renderBlock(
  block: MarkdownBlock,
  isDay: boolean,
  key: string,
  onWikiLinkClick?: (target: string) => void
): ReactNode {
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
      const tag = `h${block.level}` as const;
      return createElement(
        tag,
        {
          key,
          className: twMerge(
            sizeClasses[block.level],
            block.level <= 2 && (isDay ? "border-b border-gray-200 pb-1.5" : "border-b border-zinc-800 pb-1.5")
          ),
        },
        renderInlines(block.inlines, isDay, key, onWikiLinkClick)
      );
    }

    case "paragraph":
      return createElement(
        "p",
        { key, className: "my-3 leading-[1.8]" },
        renderInlines(block.inlines, isDay, key, onWikiLinkClick)
      );

    case "code_block":
      return createElement(
        "pre",
        {
          key,
          className: twMerge(
            "my-4 p-4 rounded-lg overflow-x-auto text-[0.88em] leading-relaxed font-mono border",
            isDay
              ? "bg-gray-100 border-gray-200 text-gray-900"
              : "bg-zinc-900/90 border-zinc-800 text-zinc-100"
          ),
        },
        createElement("code", null, block.code)
      );

    case "blockquote":
      return createElement(
        "blockquote",
        {
          key,
          className: twMerge(
            "my-4 pl-4 border-l-4 italic",
            isDay
              ? "border-gray-300 text-gray-600"
              : "border-zinc-600 text-zinc-400"
          ),
        },
        block.blocks.map((child, idx) => renderBlock(child, isDay, `${key}-bq-${idx}`, onWikiLinkClick))
      );

    case "list": {
      const listTag = block.ordered ? "ol" : "ul";
      return createElement(
        listTag,
        {
          key,
          start: block.ordered ? block.start : undefined,
          className: twMerge(
            "my-3 pl-6 space-y-1.5",
            block.ordered ? "list-decimal" : "list-disc"
          ),
        },
        block.items.map((item, idx) =>
          createElement(
            "li",
            { key: `${key}-li-${idx}`, className: "leading-[1.75]" },
            renderInlines(item.inlines, isDay, `${key}-li-${idx}`, onWikiLinkClick),
            item.children?.map((child, cIdx) =>
              renderBlock(child, isDay, `${key}-li-${idx}-c-${cIdx}`, onWikiLinkClick)
            )
          )
        )
      );
    }

    case "table":
      return createElement(
        "div",
        { key, className: "my-4 overflow-x-auto" },
        createElement(
          "table",
          {
            className: twMerge(
              "w-full border-collapse text-[0.92em]",
              isDay ? "border-gray-300" : "border-zinc-700"
            ),
          },
          createElement(
            "thead",
            null,
            createElement(
              "tr",
              { className: isDay ? "bg-gray-100" : "bg-zinc-800/80" },
              block.headers.map((cell, cIdx) =>
                createElement(
                  "th",
                  {
                    key: `${key}-th-${cIdx}`,
                    className: twMerge(
                      "px-3 py-2 font-semibold border",
                      isDay ? "border-gray-300" : "border-zinc-700",
                      alignClass(block.alignments[cIdx] ?? null)
                    ),
                  },
                  renderInlines(cell, isDay, `${key}-th-${cIdx}`, onWikiLinkClick)
                )
              )
            )
          ),
          createElement(
            "tbody",
            null,
            block.rows.map((row, rIdx) =>
              createElement(
                "tr",
                {
                  key: `${key}-tr-${rIdx}`,
                  className:
                    rIdx % 2 === 1
                      ? isDay
                        ? "bg-gray-50/70"
                        : "bg-zinc-900/40"
                      : undefined,
                },
                block.headers.map((_, cIdx) =>
                  createElement(
                    "td",
                    {
                      key: `${key}-td-${rIdx}-${cIdx}`,
                      className: twMerge(
                        "px-3 py-2 border",
                        isDay ? "border-gray-300" : "border-zinc-700",
                        alignClass(block.alignments[cIdx] ?? null)
                      ),
                    },
                    renderInlines(row[cIdx] ?? [], isDay, `${key}-td-${rIdx}-${cIdx}`, onWikiLinkClick)
                  )
                )
              )
            )
          )
        )
      );

    case "hr":
      return createElement("hr", {
        key,
        className: twMerge(
          "my-6 border-0 border-t",
          isDay ? "border-gray-300" : "border-zinc-700"
        ),
      });
  }
}

export interface MarkdownContentProps {
  blocks: MarkdownBlock[];
  isDay: boolean;
  emptyFallback?: ReactNode;
  onWikiLinkClick?: (target: string) => void;
}

/**
 * Shared Markdown AST-to-HTML renderer used by both the live preview and PDF export.
 */
export function MarkdownContent({
  blocks,
  isDay,
  emptyFallback = null,
  onWikiLinkClick,
}: MarkdownContentProps): Component {
  if (blocks.length === 0) {
    return createElement(Fragment, null, emptyFallback);
  }

  return createElement(
    Fragment,
    null,
    blocks.map((block, idx) => renderBlock(block, isDay, `md-${idx}`, onWikiLinkClick))
  );
}
