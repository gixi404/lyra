---
name: Lyra
description: Distraction-free local-first desktop note and Markdown editor with dual dark/light themes.
colors:
  accent: "#70C9F4"
  accent-hover: "#98DDFB"
  accent-text: "#056391"
  accent-subtle-light: "#E0F3FC"
  danger: "#F07575"
  danger-hover: "#FF9696"
  danger-text: "#A92B35"
  danger-subtle-light: "#FDECEC"
  ink: "#181B20"
  dark-background: "#101010"
  dark-surface: "#18181B"
  dark-surface-elevated: "#1A1A1A"
  dark-border: "#27272A"
  dark-text-primary: "#F4F4F5"
  dark-text-secondary: "#A1A1AA"
  light-background: "#F7F8FA"
  light-surface: "#FFFFFF"
  light-hover: "#F5F5F4"
  light-border: "#E5E5E5"
  light-text-primary: "#171717"
  light-text-secondary: "#525252"
typography:
  ui-body:
    fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, Ubuntu, Cantarell, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
  ui-label:
    fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, Ubuntu, Cantarell, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 500
  editor-default:
    fontFamily: '"iA Writer Duo", monospace'
    fontSize: "1rem"
rounded:
  md: "6px"
  lg: "8px"
  xl: "12px"
  "2xl": "16px"
spacing:
  sm: "8px"
  md: "16px"
  lg: "24px"
components:
  control-button:
    rounded: "{rounded.md}"
    height: "40px"
    padding: "0 12px"
  modal-surface:
    rounded: "{rounded.2xl}"
    padding: "24px"
---

# Design System: Lyra

## Overview

**Creative North Star: "The Quiet Writing Desk"**

Lyra is a calm, focused desktop writing environment. Its chrome stays restrained and predictable—clean borders, subtle elevation, and generous breathing room—so the user's words and note hierarchy remain the primary visual focus in both dark ("Noche") and light ("Día") modes.

**Key Characteristics:**
- Dual-theme parity (`html.dark` and `html.light` / `isDay`) with semantic CSS custom properties in `src/styles.css`.
- Restrained sky-blue (`#70C9F4`) and soft coral (`#F07575`) accents reserved for active states, focus rings, and destructive confirmations.
- Crisp 1px borders and subtle `shadow-sm` / `shadow-2xl` elevation for floating menus and modal dialogs.

## Colors

Lyra pairs neutral zinc/neutral surfaces with a shared sky-blue primary accent and coral-red danger accent, using darkened text variants on light backgrounds to guarantee WCAG AA contrast.

### Primary
- **Lyra Sky** (`#70C9F4`): Active highlights, focus rings (`focus-visible:ring-accent`), and primary action accents in dark mode.
- **Lyra Sky Hover** (`#98DDFB`): Hover state for primary sky-filled controls.
- **Lyra Sky Text** (`#056391`): Accessible sky accent for text and icons on light surfaces (AA 6.56:1).
- **Lyra Ink** (`#181B20`): Dark foreground text placed over solid sky or coral fills.

### Danger / Destructive
- **Lyra Coral** (`#F07575`): Destructive actions, archive/delete hovers, and error states in dark mode.
- **Lyra Coral Text** (`#A92B35`): Accessible danger text on light surfaces (AA 6.81:1).

### Neutrals
- **Dark Mode**: Page `#101010`, surface `#18181B`, elevated control `#1A1A1A`, border/hover `#27272A`, primary text `#F4F4F5`, secondary text `#A1A1AA`.
- **Light Mode**: Page `#F7F8FA`, surface `#FFFFFF`, hover `#F5F5F4`, border `#E5E5E5`, primary text `#171717`, secondary text `#525252`.

## Typography

- **UI Chrome**: System sans-serif stack (`system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, ...`) with `text-xs` (`0.75rem`) for secondary metadata and `text-sm` (`0.875rem`) for controls, labels, and list items.
- **Editor**: User-selectable across 15 bundled `@fontsource/*` families (`iA Writer Duo`, `Inter`, `Fira Code`, `JetBrains Mono`, `Roboto`, `Lora`, `Merriweather`, `Open Sans`, `Poppins`, `Montserrat`, `Source Code Pro`, `Space Mono`, `Playfair Display`, `Nunito`, `Cinzel`).
- **Tabular Numerals**: Used for numeric readouts (scroll speed, match counters) via `tabular-nums`.

## Layout

- **Main Views**: Centered single-column reading/list/preferences containers (`max-w-[540px]` in Preferences) with generous vertical rhythm (`gap-y-10 sm:gap-y-14`) and independent scroll containers (`html.in-list-scroll`, `html.in-editor`).
- **Floating Header / Hidden Header**: Fixed top bar (`h-10`) that recedes cleanly when hidden in editor mode.

## Elevation & Depth

- **Controls & Inputs**: Flat `1px` border with `shadow-sm` on interactive buttons.
- **Context Menus & Modals**: Portaled to `document.body` (`fixed` positioning) with `bg-black/60` or `bg-black/70` + `backdrop-blur-sm` backdrop and `shadow-2xl` on the surface card.

## Shapes

- **Controls & Selects**: `rounded-md` (`6px`) or `rounded-lg` (`8px`).
- **Floating Icon Buttons & Inputs**: `rounded-xl` (`12px`).
- **Modals & Dialogs**: `rounded-2xl` (`16px`).

## Components

- **Shared Context Menus (`ContextMenu.tsx`)**: Portaled floating panel with anchor tracking (`requestAnimationFrame` + `ResizeObserver`). "Información" is always first on active items, followed by a separator; all actions include icons.
- **Shared Modals (`Modal.tsx`, `InfoModal.tsx`, `MoveItemDialog.tsx`, `DefaultAppModal.tsx`)**: All dialogs respect `isDay`, close on `Escape` and backdrop click, and use `focus-visible:ring-2 focus-visible:ring-accent` on interactive buttons.
- **Preferences Controls (`Preferences.tsx`)**: Uniform `w-[140px] sm:w-[160px] h-10` right-aligned controls with `text-sm font-medium`, `shadow-sm`, and `disabled:opacity-40 disabled:cursor-not-allowed`.

## Do's and Don'ts

- **Do** use semantic theme tokens (`--color-accent`, `--color-danger-text`, `--color-surface`) or `isDay`-aware classes for both light and dark modes.
- **Do** include `focus-visible:ring-2 focus-visible:ring-accent` whenever `outline-none` is applied to interactive elements.
- **Do** use Tailwind v3 utilities (`shadow-sm`, `backdrop-blur-sm`) — never Tailwind v4-only classes like `shadow-xs` or `backdrop-blur-xs`.
- **Don't** render context menus inline inside `Collapsible` containers; always portal to `document.body`.
- **Don't** use Markdown syntax in changelog items rendered as plain-text `<li>` elements.
