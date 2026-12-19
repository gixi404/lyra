export interface CaretMeasurement {
  caretTop: number;
  caretLeft: number;
  caretHeight: number;
  lineHeight: number;
}

export interface CaretParticleCoords {
  x: number;
  y: number;
}

export interface CaretMeasureCache {
  layoutKey: string;
  paddingTop: number;
  lineHeight: number;
  lineStart: number;
  prefixHeight: number;
  lastTextLength: number;
  valid: boolean;
}

export function createCaretMeasureCache(): CaretMeasureCache {
  return {
    layoutKey: "",
    paddingTop: 0,
    lineHeight: 0,
    lineStart: 0,
    prefixHeight: 0,
    lastTextLength: 0,
    valid: false,
  };
}

export function invalidateCaretMeasureCache(cache: CaretMeasureCache): void {
  cache.valid = false;
}

/**
 * Computes particle spawn coordinates inside the editor viewport from a caret
 * measurement and the textarea's current scrollTop.
 *
 * Uses the caret span's own height (which excludes line-height half-leading
 * already baked into offsetTop) so particles center on the actual caret.
 */
export function computeCaretParticleCoords(
  measurement: CaretMeasurement,
  scrollTop: number
): CaretParticleCoords {
  const caretCenterOffset =
    measurement.caretHeight > 0
      ? Math.min(measurement.caretHeight, measurement.lineHeight) * 0.5
      : measurement.lineHeight * 0.5;

  return {
    x: measurement.caretLeft,
    y: measurement.caretTop - scrollTop + caretCenterOffset,
  };
}

function measureSegmentHeight(
  mirror: HTMLDivElement,
  segmentText: string
): number {
  mirror.textContent = segmentText;
  const marker = document.createElement("span");
  marker.textContent = "\u200B";
  mirror.appendChild(marker);
  return marker.offsetTop;
}

function syncMirrorStyles(
  textarea: HTMLTextAreaElement,
  mirror: HTMLDivElement,
  cache: CaretMeasureCache,
  layoutKey: string
): void {
  const style = window.getComputedStyle(textarea);
  const paddingTop = parseFloat(style.paddingTop) || 0;
  const lineHeight =
    parseFloat(style.lineHeight) || (parseFloat(style.fontSize) || 16) * 1.9;

  mirror.style.whiteSpace = "pre-wrap";
  mirror.style.wordBreak = "break-word";
  mirror.style.overflowWrap = "break-word";
  mirror.style.fontVariantLigatures = "none";
  mirror.style.fontFeatureSettings = '"liga" 0, "clig" 0, "calt" 0';
  mirror.style.boxSizing = "border-box";
  // Use clientWidth so the mirror matches the textarea's actual content
  // area (excluding any scrollbar gutter) and wraps text identically.
  mirror.style.width = `${textarea.clientWidth}px`;
  mirror.style.fontFamily = style.fontFamily;
  mirror.style.fontSize = style.fontSize;
  mirror.style.fontWeight = style.fontWeight;
  mirror.style.fontStyle = style.fontStyle;
  mirror.style.lineHeight = style.lineHeight;
  mirror.style.letterSpacing = style.letterSpacing;
  mirror.style.wordSpacing = style.wordSpacing;
  mirror.style.tabSize = style.tabSize;
  mirror.style.textAlign = style.textAlign;
  mirror.style.textIndent = style.textIndent;
  mirror.style.paddingLeft = style.paddingLeft;
  mirror.style.paddingRight = style.paddingRight;
  mirror.style.paddingTop = "0px";
  mirror.style.paddingBottom = "0px";

  cache.layoutKey = layoutKey;
  cache.paddingTop = paddingTop;
  cache.lineHeight = lineHeight;
  cache.valid = false;
}

/**
 * Measures the caret position in O(current paragraph) time during normal typing
 * by caching mirror styles and the cumulative height of preceding paragraphs.
 */
export function measureCaretIncremental(
  textarea: HTMLTextAreaElement,
  position: number,
  layoutKey: string,
  mirrorRef: { current: HTMLDivElement | null },
  cache: CaretMeasureCache
): CaretMeasurement {
  let mirror = mirrorRef.current;
  if (!mirror) {
    mirror = document.createElement("div");
    mirror.style.position = "absolute";
    mirror.style.top = "-9999px";
    mirror.style.left = "-9999px";
    mirror.style.visibility = "hidden";
    mirror.style.pointerEvents = "none";
    document.body.appendChild(mirror);
    mirrorRef.current = mirror;
  }

  if (cache.layoutKey !== layoutKey) {
    syncMirrorStyles(textarea, mirror, cache, layoutKey);
  }

  const text = textarea.value;
  const pos = Math.max(0, Math.min(position, text.length));
  const lineStart = pos > 0 ? text.lastIndexOf("\n", pos - 1) + 1 : 0;

  if (lineStart === 0) {
    cache.prefixHeight = cache.paddingTop;
    cache.lineStart = 0;
    cache.valid = true;
  } else if (!cache.valid) {
    cache.prefixHeight =
      cache.paddingTop + measureSegmentHeight(mirror, text.slice(0, lineStart));
    cache.lineStart = lineStart;
    cache.valid = true;
  } else if (lineStart > cache.lineStart) {
    const delta = measureSegmentHeight(
      mirror,
      text.slice(cache.lineStart, lineStart)
    );
    cache.prefixHeight += delta;
    cache.lineStart = lineStart;
  } else if (lineStart < cache.lineStart) {
    if (
      text.length === cache.lastTextLength &&
      cache.lineStart - lineStart <= 4096
    ) {
      const delta = measureSegmentHeight(
        mirror,
        text.slice(lineStart, cache.lineStart)
      );
      cache.prefixHeight = Math.max(cache.paddingTop, cache.prefixHeight - delta);
    } else {
      cache.prefixHeight =
        cache.paddingTop + measureSegmentHeight(mirror, text.slice(0, lineStart));
    }
    cache.lineStart = lineStart;
  }

  cache.lastTextLength = text.length;

  mirror.textContent = text.slice(lineStart, pos);
  const caretSpan = document.createElement("span");
  caretSpan.textContent = "\u200B";
  mirror.appendChild(caretSpan);

  return {
    caretTop: cache.prefixHeight + caretSpan.offsetTop,
    caretLeft: caretSpan.offsetLeft,
    caretHeight: caretSpan.offsetHeight,
    lineHeight: cache.lineHeight,
  };
}
