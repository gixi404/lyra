import { useEffect, useRef, useState, type FormEvent, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { animated, useTransition } from "@react-spring/web";
import { ChevronDown } from "lucide-react";
import { themes } from "../utils/helpers.ts";
import { SUPPORTED_NOTE_EXTENSIONS } from "../utils/noteName.ts";
import { useTranslation } from "../i18n/index.ts";
import FolderPicker from "./FolderPicker.tsx";

export default function CreateNoteDialog({ isOpen, folders, initialFolder = "", onClose, onCreate, onCreateFolder }: {
  isOpen: boolean;
  folders: string[];
  initialFolder?: string;
  onClose: () => void;
  onCreate: (name: string, folder: string) => void;
  onCreateFolder: (parent: string, name: string) => Promise<string>;
}) {
  const { t } = useTranslation();
  const { isDay } = themes();
  const [name, setName] = useState("");
  const [extensionMode, setExtensionMode] = useState<".txt" | ".md" | "other">(".txt");
  const [isExtMenuOpen, setIsExtMenuOpen] = useState(false);
  const [customExtension, setCustomExtension] = useState("");
  // Extensión no soportada ya avisada tras pulsar «Crear»; el segundo clic confirma la creación.
  const [warnedExtension, setWarnedExtension] = useState<string | null>(null);
  const [folder, setFolder] = useState(initialFolder);
  const inputRef = useRef<HTMLInputElement>(null);
  const extMenuRef = useRef<HTMLDivElement>(null);

  const transitions = useTransition(isOpen, {
    from: { opacity: 0, transform: "scale(0.96) translateY(6px)" },
    enter: { opacity: 1, transform: "scale(1) translateY(0px)" },
    leave: { opacity: 0, transform: "scale(0.96) translateY(6px)" },
    config: { duration: 150 },
  });

  useEffect(() => {
    if (!isOpen) return;
    setName("");
    setExtensionMode(".txt");
    setIsExtMenuOpen(false);
    setCustomExtension("");
    setFolder(initialFolder);

    const focusInput = () => {
      if (inputRef.current) {
        inputRef.current.focus();
        const len = inputRef.current.value.length;
        inputRef.current.setSelectionRange(len, len);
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
  }, [isOpen, initialFolder]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose]);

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

  useEffect(() => {
    if (!isExtMenuOpen) return;
    const handleOutside = (e: globalThis.MouseEvent) => {
      if (extMenuRef.current && !extMenuRef.current.contains(e.target as Node)) {
        setIsExtMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", handleOutside);
    return () => window.removeEventListener("mousedown", handleOutside);
  }, [isExtMenuOpen]);

  const normalizedCustomExt = customExtension.trim().replace(/^\.+/, "");
  const isCustomExtEmpty = extensionMode === "other" && normalizedCustomExt.length === 0;
  const isCustomExtValid =
    extensionMode !== "other" ||
    (normalizedCustomExt.length > 0 && /^[a-zA-Z0-9_-]+$/.test(normalizedCustomExt));
  const resolvedExtension =
    extensionMode === "other" ? `.${normalizedCustomExt}` : extensionMode;
  const isUnsupportedCustomExt =
    extensionMode === "other" &&
    isCustomExtValid &&
    !SUPPORTED_NOTE_EXTENSIONS.includes(
      resolvedExtension.toLowerCase() as (typeof SUPPORTED_NOTE_EXTENSIONS)[number]
    );

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    // Los formularios de diálogos anidados (como la creación de carpeta del
    // selector de destino) se montan por portal, pero sus eventos React siguen
    // burbujeando hasta este formulario. Solo este formulario debe crear el archivo.
    if (e.target !== e.currentTarget) return;
    const rawName = name.trim();
    if (!rawName || !isCustomExtValid) return;
    if (isUnsupportedCustomExt && warnedExtension !== resolvedExtension.toLowerCase()) {
      setWarnedExtension(resolvedExtension.toLowerCase());
      return;
    }
    const finalName = rawName.toLowerCase().endsWith(resolvedExtension.toLowerCase())
      ? rawName
      : `${rawName}${resolvedExtension}`;
    onCreate(finalName, folder);
  };

  const handleBackdropClick = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    onClose();
  };

  const handleBackdropEvent = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };

  const targetElement = document.getElementById("modal-root") || document.body;

  return (
    <>
      {transitions(
        (styles, item) =>
          item &&
          createPortal(
            <animated.div
              style={{ opacity: styles.opacity }}
              className="fixed inset-0 z-[9999] flex items-center justify-center p-4 bg-black/70"
              onMouseDown={handleBackdropEvent}
              onMouseUp={handleBackdropEvent}
              onClick={handleBackdropClick}
            >
              {/* aria-label={d.NewNote} */}
              <animated.div
                style={{ transform: styles.transform }}
                role="dialog"
                aria-modal="true"
                aria-label={t("explorer.newNote")}
                className={`w-[420px] max-w-[92vw] p-6 rounded-2xl shadow-2xl border select-none ${
                  isDay
                    ? "bg-white border-neutral-200 text-neutral-900"
                    : "bg-zinc-900 border-zinc-800 text-zinc-100"
                }`}
                onMouseDown={e => e.stopPropagation()}
                onMouseUp={e => e.stopPropagation()}
                onClick={e => e.stopPropagation()}
              >
                <form onSubmit={handleSubmit}>
                  <label
                    className="block text-sm mb-2"
                    htmlFor="new-note-name"
                  >
                    {t("explorer.createNoteDialog.newFileNameLabel")}
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      id="new-note-name"
                      ref={inputRef}
                      autoFocus
                      type="text"
                      spellCheck={false}
                      autoCorrect="off"
                      autoCapitalize="off"
                      value={name}
                      onChange={e => setName(e.target.value)}
                      placeholder={t("explorer.createNoteDialog.placeholder")}
                      className={`flex-1 min-w-0 px-4 py-2.5 text-sm rounded-xl border outline-none transition-all ${
                        isDay
                          ? "bg-neutral-50 border-neutral-300 text-neutral-900 focus:border-accent focus:bg-white focus:ring-2 focus:ring-accent/20"
                          : "bg-zinc-800/80 border-zinc-700 text-zinc-100 focus:border-accent focus:bg-zinc-800 focus:ring-2 focus:ring-accent/20"
                      }`}
                    />
                    <div ref={extMenuRef} className="relative shrink-0">
                      <button
                        type="button"
                        aria-label={t("explorer.createNoteDialog.fileTypeAria")}
                        aria-haspopup="listbox"
                        aria-expanded={isExtMenuOpen}
                        onClick={() => setIsExtMenuOpen(prev => !prev)}
                        className={`w-20 h-[42px] px-3 text-sm rounded-xl border outline-none transition-all cursor-pointer flex items-center justify-between gap-2 focus-visible:ring-2 focus-visible:ring-accent ${
                          isDay
                            ? "bg-neutral-50 border-neutral-300 text-neutral-900 hover:bg-neutral-100 focus:border-accent"
                            : "bg-zinc-800/80 border-zinc-700 text-zinc-100 hover:bg-zinc-800 focus:border-accent"
                        }`}
                      >
                        <span>
                          {extensionMode === ".txt" ? "TXT" : extensionMode === ".md" ? "MD" : "Otro"}
                        </span>
                        <ChevronDown
                          size={15}
                          className={`transition-transform duration-150 ${isExtMenuOpen ? "rotate-180" : ""}`}
                        />
                      </button>

                      {isExtMenuOpen && (
                        <div
                          role="listbox"
                          aria-label={t("explorer.createNoteDialog.fileTypeAria")}
                          className={`absolute right-0 mt-1.5 w-28 rounded-xl border shadow-lg py-1 z-50 ${
                            isDay
                              ? "bg-white border-neutral-200 text-neutral-900"
                              : "bg-zinc-900 border-zinc-700 text-zinc-100"
                          }`}
                        >
                          {(
                            [
                              { value: ".txt", label: "TXT" },
                              { value: ".md", label: "MD" },
                              { value: "other", label: "Otro" },
                            ] as const
                          ).map(opt => {
                            const selected = extensionMode === opt.value;
                            return (
                              <button
                                key={opt.value}
                                type="button"
                                role="option"
                                aria-selected={selected}
                                onClick={() => {
                                  setExtensionMode(opt.value);
                                  setIsExtMenuOpen(false);
                                }}
                                className={`w-full text-left px-3 py-1.5 text-sm transition-colors cursor-pointer ${
                                  selected
                                    ? isDay
                                      ? "bg-accent-subtle text-accent-text font-semibold"
                                      : "bg-accent/15 text-accent font-semibold"
                                    : isDay
                                      ? "hover:bg-neutral-100"
                                      : "hover:bg-zinc-800"
                                }`}
                              >
                                {opt.label}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </div>

                  {extensionMode === "other" && (
                    <div className="mt-4">
                      <label className="block text-sm mb-2" htmlFor="custom-note-ext">
                        {t("explorer.createNoteDialog.customExtension")}
                      </label>
                      <input
                        id="custom-note-ext"
                        type="text"
                        value={customExtension}
                        onChange={e => {
                          setCustomExtension(e.target.value);
                          setWarnedExtension(null);
                        }}
                        placeholder={t("explorer.createNoteDialog.customFormatPlaceholder")}
                        className={`w-full px-4 py-2.5 text-sm rounded-xl border outline-none transition-all ${
                          isDay
                            ? "bg-neutral-50 border-neutral-300 text-neutral-900 focus:border-accent focus:bg-white focus:ring-2 focus:ring-accent/20"
                            : "bg-zinc-800/80 border-zinc-700 text-zinc-100 focus:border-accent focus:bg-zinc-800 focus:ring-2 focus:ring-accent/20"
                        }`}
                      />
                      {!isCustomExtValid && !isCustomExtEmpty && (
                        <p className={`mt-1.5 text-xs ${isDay ? "text-danger-text" : "text-danger"}`}>
                          {t("explorer.createNoteDialog.invalidCustomExtension")}
                        </p>
                      )}
                      {isUnsupportedCustomExt && warnedExtension === resolvedExtension.toLowerCase() && (
                        <p className={`mt-1.5 text-xs ${isDay ? "text-amber-700" : "text-amber-400"}`}>
                          {t("explorer.createNoteDialog.unsupportedCustomExtension", { ext: resolvedExtension })}
                        </p>
                      )}
                    </div>
                  )}

                  <div className="mt-4">
                    <FolderPicker
                      folders={folders}
                      value={folder}
                      onChange={setFolder}
                      onCreateFolder={onCreateFolder}
                    />
                  </div>

                  <div className="flex items-center gap-3 mt-6">
                    <button
                      type="button"
                      onClick={onClose}
                      className={`flex-1 px-4 py-2 text-sm font-medium rounded-xl transition-colors select-none outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                        isDay
                          ? "text-neutral-600 enabled:hover:bg-neutral-100"
                          : "text-zinc-400 enabled:hover:bg-zinc-800 enabled:hover:text-zinc-200"
                      } disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:shadow-none`}
                    >
                      {t("common.cancel")}
                    </button>
                    <button
                      type="submit"
                      disabled={!name.trim()}
                      className="flex-1 px-4 py-2 text-sm font-semibold rounded-xl transition-all select-none outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-1 bg-accent enabled:hover:bg-accent-hover text-ink shadow-accent/20 active:enabled:scale-95 disabled:opacity-40 disabled:cursor-not-allowed disabled:shadow-none disabled:active:scale-100 disabled:hover:bg-accent"
                    >
                      {t("common.create")}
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
