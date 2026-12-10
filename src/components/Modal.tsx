import { useEffect, useRef, useState, type FormEvent, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { animated, useTransition } from "@react-spring/web";
import { themes } from "../utils/helpers.ts";
import { useTranslation } from "../i18n/index.ts";
import type { Component } from "../utils/types.ts";

interface ModalProps {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: (value?: string) => void;
  title: string;
  description?: string;
  hasInput?: boolean;
  initialValue?: string;
  inputPlaceholder?: string;
  confirmText?: string;
  cancelText?: string;
  variant?: "primary" | "danger";
  busy?: boolean;
  autoSelectInput?: boolean;
  error?: string;
}

function Modal({
  isOpen,
  onClose,
  onConfirm,
  title,
  description,
  hasInput = false,
  initialValue = "",
  inputPlaceholder = "",
  confirmText,
  cancelText,
  variant = "primary",
  busy = false,
  autoSelectInput = false,
  error = "",
}: ModalProps): Component | null {
  const { isDay } = themes();
  const [inputValue, setInputValue] = useState(initialValue);
  const inputRef = useRef<HTMLInputElement>(null);

  const transitions = useTransition(isOpen, {
    from: { opacity: 0, transform: "scale(0.96) translateY(6px)" },
    enter: { opacity: 1, transform: "scale(1) translateY(0px)" },
    leave: { opacity: 0, transform: "scale(0.96) translateY(6px)" },
    config: { duration: 150 },
  });

  useEffect(() => {
    if (isOpen) {
      setInputValue(initialValue);
      const focusInput = () => {
        if (inputRef.current) {
          inputRef.current.focus();
          if (autoSelectInput) {
            inputRef.current.select();
          } else {
            const len = inputRef.current.value.length;
            inputRef.current.setSelectionRange(len, len);
          }
        }
      };

      const rafId = requestAnimationFrame(focusInput);
      const t1 = setTimeout(focusInput, 50);
      const t2 = setTimeout(focusInput, 160);
      return () => {
        cancelAnimationFrame(rafId);
        clearTimeout(t1);
        clearTimeout(t2);
      };
    }
  }, [isOpen, initialValue, autoSelectInput]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!isOpen) return;
      if (e.key === "Escape" && !busy) {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [isOpen, onClose, busy]);

  useEffect(() => {
    if (!isOpen) return;
    const preventScroll = (e: WheelEvent | TouchEvent): void => {
      const target = e.target as HTMLElement | null;
      if (target?.closest(".modal-scrollable")) return;
      e.preventDefault();
    };
    window.addEventListener("wheel", preventScroll, { passive: false });
    window.addEventListener("touchmove", preventScroll, { passive: false });
    return () => {
      window.removeEventListener("wheel", preventScroll);
      window.removeEventListener("touchmove", preventScroll);
    };
  }, [isOpen]);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    // El modal se monta por portal bajo árboles React ajenos (por ejemplo, el
    // diálogo de creación de archivos). Sin esto, el submit del formulario de
    // la carpeta burbujearía al formulario padre y crearía el archivo antes de
    // que la nueva carpeta se seleccione como destino.
    e.stopPropagation();
    if (busy) return;
    if (hasInput && !inputValue.trim()) return;
    onConfirm(hasInput ? inputValue.trim() : undefined);
  };

  const handleBackdropClick = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!busy) onClose();
  };

  const handleBackdropEvent = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };

  const { t } = useTranslation();
  const finalConfirmText = confirmText || (variant === "danger" ? t("common.delete") : t("common.add"));
  const finalCancelText = cancelText || t("common.cancel");
  const targetElement = document.getElementById("modal-root") || document.body;

  return (
    <>
      {transitions(
        (styles, item) =>
          item &&
          createPortal(
            <animated.div
              style={{ opacity: styles.opacity }}
              aria-busy={busy}
              className="fixed inset-0 z-[9999] flex items-center justify-center p-4 bg-black/70"
              onMouseDown={handleBackdropEvent}
              onMouseUp={handleBackdropEvent}
              onClick={handleBackdropClick}
            >
              <animated.div
                style={{ transform: styles.transform }}
                className={`w-[420px] max-w-[92vw] p-6 rounded-2xl shadow-2xl border select-none ${
                  isDay
                    ? "bg-white border-neutral-200 text-neutral-900"
                    : "bg-zinc-900 border-zinc-800 text-zinc-100"
                }`}
                onMouseDown={e => e.stopPropagation()}
                onMouseUp={e => e.stopPropagation()}
                onClick={e => e.stopPropagation()}
              >
                <h3 className="text-lg font-semibold tracking-tight">{title}</h3>
                {description && (
                  <p
                    className={`mt-2 text-sm ${
                      isDay ? "text-neutral-600" : "text-zinc-400"
                    }`}
                  >
                    {description}
                  </p>
                )}

                <form onSubmit={handleSubmit} className="mt-4">
                  {hasInput && (
                    <input
                      ref={inputRef}
                      autoFocus
                      type="text"
                      spellCheck={false}
                      autoCorrect="off"
                      autoCapitalize="off"
                      value={inputValue}
                      onChange={e => setInputValue(e.target.value)}
                      placeholder={inputPlaceholder}
                      className={`w-full px-4 py-2.5 text-sm rounded-xl border outline-none transition-all ${
                        isDay
                          ? "bg-neutral-50 border-neutral-300 text-neutral-900 focus:border-accent focus:bg-white focus:ring-2 focus:ring-accent/20"
                          : "bg-zinc-800/80 border-zinc-700 text-zinc-100 focus:border-accent focus:bg-zinc-800 focus:ring-2 focus:ring-accent/20"
                      }`}
                    />
                  )}
                  {error && (
                    <p role="alert" className={`mt-2 text-sm ${isDay ? "text-danger-text" : "text-danger"}`}>
                      {error}
                    </p>
                  )}

                  <div className="flex items-center gap-3 mt-6">
                    <button
                      type="button"
                      onClick={onClose}
                      disabled={busy}
                      className={`flex-1 px-4 py-2 text-sm font-medium rounded-xl transition-colors select-none outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                        busy
                          ? "opacity-40 cursor-not-allowed text-neutral-400"
                          : isDay
                          ? "text-neutral-600 enabled:hover:bg-neutral-100"
                          : "text-zinc-400 enabled:hover:bg-zinc-800 enabled:hover:text-zinc-200"
                      } disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:shadow-none`}
                    >
                      {finalCancelText}
                    </button>
                    <button
                      type="submit"
                      disabled={busy}
                      className={`flex-1 px-4 py-2 text-sm font-semibold rounded-xl transition-all select-none outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-1 ${
                        busy
                          ? `${variant === "danger" ? "bg-danger text-ink" : "bg-accent text-ink"} opacity-40 cursor-not-allowed shadow-none`
                          : variant === "danger"
                          ? "bg-danger enabled:hover:bg-danger-hover text-ink shadow-danger/20 active:enabled:scale-95"
                          : "bg-accent enabled:hover:bg-accent-hover text-ink shadow-accent/20 active:enabled:scale-95"
                      } disabled:opacity-40 disabled:cursor-not-allowed disabled:shadow-none disabled:active:scale-100 ${
                        variant === "danger"
                          ? "disabled:hover:bg-danger"
                          : "disabled:hover:bg-accent"
                      }`}
                    >
                      {finalConfirmText}
                    </button>
                  </div>
                </form>
              </animated.div>
            </animated.div>,
            targetElement
          )
      )}
    </>
  );
}

export default Modal;
