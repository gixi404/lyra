import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { animated, useTransition } from "@react-spring/web";
import { Check, ChevronDown } from "lucide-react";
import { twMerge } from "tailwind-merge";
import { computeMenuPosition, isSameMenuPosition, type MenuPlacement } from "../utils/menuPosition.ts";
import type { Component } from "../utils/types.ts";

export interface CustomSelectOption {
  readonly value: string;
  readonly label: string;
  readonly selectedLabel?: string;
}

interface CustomSelectProps {
  value: string;
  options: readonly CustomSelectOption[];
  onChange: (value: string) => void;
  ariaLabel: string;
  isDay: boolean;
  className?: string;
  disabled?: boolean;
}

const FALLBACK_LIST_HEIGHT = 220;

export default function CustomSelect({
  value,
  options,
  onChange,
  ariaLabel,
  isDay,
  className,
  disabled = false,
}: CustomSelectProps): Component {
  const [open, setOpen] = useState(false);
  const [placement, setPlacement] = useState<MenuPlacement>("bottom");
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
  const [menuHeight, setMenuHeight] = useState<number>(FALLBACK_LIST_HEIGHT);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  const transitions = useTransition(open, {
    from: { opacity: 0, transform: `scale(0.96) translateY(${placement === "top" ? "-4px" : "4px"})` },
    enter: { opacity: 1, transform: "scale(1) translateY(0px)" },
    leave: { opacity: 0, transform: `scale(0.96) translateY(${placement === "top" ? "-4px" : "4px"})` },
    config: { duration: 150 },
  });

  const updatePosition = useCallback((preferred?: MenuPlacement): void => {
    const trigger = buttonRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const panel = listRef.current;
    const result = computeMenuPosition({
      anchor: {
        top: rect.top,
        left: rect.left,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
      },
      menu: {
        width: rect.width,
        height: panel?.offsetHeight || menuHeight,
      },
      viewport: { width: window.innerWidth, height: window.innerHeight },
      align: "start",
      preferredPlacement: preferred,
    });
    setPosition(previous =>
      isSameMenuPosition(previous, result)
        ? previous
        : { top: result.top, left: result.left }
    );
    setPlacement(result.placement);
  }, [menuHeight]);

  function toggle(): void {
    if (disabled) return;
    if (!open) {
      const trigger = buttonRef.current;
      if (trigger) {
        const rect = trigger.getBoundingClientRect();
        const result = computeMenuPosition({
          anchor: {
            top: rect.top,
            left: rect.left,
            right: rect.right,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height,
          },
          menu: { width: rect.width, height: menuHeight },
          viewport: { width: window.innerWidth, height: window.innerHeight },
          align: "start",
          preferredPlacement: "bottom",
        });
        setPlacement(result.placement);
        setPosition({ top: result.top, left: result.left });
      }
    }
    setOpen(previous => !previous);
  }

  useLayoutEffect(() => {
    if (!open) return;
    const measured = listRef.current?.offsetHeight ?? 0;
    if (measured && measured !== menuHeight) setMenuHeight(measured);
    updatePosition(placement);
  }, [open, placement, updatePosition, menuHeight]);

  useEffect(() => {
    if (!open) return;
    const handleViewportChange = (): void => updatePosition(placement);
    window.addEventListener("resize", handleViewportChange);
    window.addEventListener("scroll", handleViewportChange, true);
    return () => {
      window.removeEventListener("resize", handleViewportChange);
      window.removeEventListener("scroll", handleViewportChange, true);
    };
  }, [open, placement, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        buttonRef.current?.focus();
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        const items = Array.from(
          listRef.current?.querySelectorAll<HTMLButtonElement>('button[role="option"]') ?? []
        );
        if (items.length === 0) return;
        event.preventDefault();
        const active = document.activeElement as HTMLButtonElement | null;
        const currentIdx = active ? items.indexOf(active) : -1;
        const nextIdx =
          event.key === "ArrowDown"
            ? (currentIdx < items.length - 1 ? currentIdx + 1 : 0)
            : (currentIdx > 0 ? currentIdx - 1 : items.length - 1);
        items[nextIdx]?.focus();
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [open]);

  const selectedOption = options.find(opt => opt.value === value) ?? options[0];
  const triggerWidth = buttonRef.current?.getBoundingClientRect().width ?? 0;

  function handleSelect(nextValue: string): void {
    onChange(nextValue);
    setOpen(false);
    buttonRef.current?.focus();
  }

  return (
    <div className="relative">
      <button
        ref={buttonRef}
        type="button"
        disabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={toggle}
        className={twMerge(
          "relative flex items-center justify-center px-8 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed",
          className
        )}
      >
        <span className="truncate text-center">{selectedOption?.selectedLabel ?? selectedOption?.label ?? value}</span>
        <ChevronDown
          size={15}
          className={twMerge("absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none shrink-0 opacity-60 transition-transform duration-150", open && "rotate-180")}
        />
      </button>

      {transitions((styles, item) =>
        item &&
        createPortal(
          <>
            <div className="fixed inset-0 z-[9998]" onMouseDown={() => setOpen(false)} />
            <animated.ul
              ref={listRef}
              role="listbox"
              aria-label={ariaLabel}
              className={twMerge(
                "fixed z-[9999] max-h-64 overflow-y-auto rounded-xl border shadow-2xl py-1 select-none",
                isDay
                  ? "bg-white border-neutral-200 text-neutral-900"
                  : "bg-zinc-900 border-zinc-800 text-zinc-100"
              )}
              style={{
                opacity: styles.opacity,
                transform: styles.transform,
                transformOrigin: placement === "top" ? "bottom left" : "top left",
                top: position?.top ?? 0,
                left: position?.left ?? 0,
                width: triggerWidth || buttonRef.current?.offsetWidth || undefined,
              }}
            >
              {options.map(opt => {
                const isSelected = opt.value === value;
                return (
                  <li key={opt.value}>
                    <button
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      onClick={() => handleSelect(opt.value)}
                      className={twMerge(
                        "w-full flex items-center justify-between gap-2 px-3 py-2 text-xs sm:text-sm text-left transition-colors cursor-pointer outline-none",
                        isSelected
                          ? isDay
                            ? "bg-accent-subtle text-accent-text font-semibold"
                            : "bg-accent/15 text-accent font-semibold"
                          : isDay
                            ? "hover:bg-neutral-100 focus-visible:bg-neutral-100"
                            : "hover:bg-zinc-800 focus-visible:bg-zinc-800"
                      )}
                    >
                      <span className="truncate">{opt.label}</span>
                      {isSelected && <Check size={14} className="shrink-0" />}
                    </button>
                  </li>
                );
              })}
            </animated.ul>
          </>,
          document.body
        )
      )}
    </div>
  );
}
