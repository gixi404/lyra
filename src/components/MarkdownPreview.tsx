import { useMemo, useRef } from "react";
import type { CSSProperties, RefObject } from "react";
import { twMerge } from "tailwind-merge";
import { useTranslation } from "../i18n/index.ts";
import { parseMarkdown } from "../utils/markdown.ts";
import { MarkdownContent } from "../utils/markdownRender.ts";
import useScrollSpeed from "../hooks/useScrollSpeed.ts";
import type { Component } from "../utils/types.ts";

interface MarkdownPreviewProps {
  content: string;
  isDay: boolean;
  fontClass: string;
  fontSize: string;
  letterSpacing: number;
  scrollRef?: RefObject<HTMLDivElement>;
  onWikiLinkClick?: (target: string) => void;
}

export default function MarkdownPreview({
  content,
  isDay,
  fontClass,
  fontSize,
  letterSpacing,
  scrollRef,
  onWikiLinkClick,
}: MarkdownPreviewProps): Component {
  const { t } = useTranslation();
  const internalRef = useRef<HTMLDivElement>(null);
  const activeRef = scrollRef ?? internalRef;
  useScrollSpeed(activeRef);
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
      ref={activeRef}
      data-testid="markdown-preview"
      className={twMerge(
        "w-full h-screen select-text",
        isDay ? "text-gray-800" : "text-gray-200",
        fontClass
      )}
      style={containerStyle}
    >
      <MarkdownContent
        blocks={blocks}
        isDay={isDay}
        emptyFallback={<p className="opacity-40 italic">{t("editor.emptyPreview")}</p>}
        onWikiLinkClick={onWikiLinkClick}
      />
    </div>
  );
}
