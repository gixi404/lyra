#!/usr/bin/env bash
set -euo pipefail

# Cleanly removes Lyra's user-level Linux integration, config, data, and WebView cache
# WITHOUT EVER touching ~/Documents/lyra.
#
# Usage:
#   ./scripts/uninstall-linux.sh            # remove Lyra user data & OS integration
#   ./scripts/uninstall-linux.sh --dry-run  # preview actions without deleting anything

APP_ID="com.lyra.dev"
DRY_RUN=0

for arg in "$@"; do
  case "$arg" in
    --dry-run)
      DRY_RUN=1
      ;;
    -h|--help)
      echo "Uso: $0 [--dry-run]"
      echo "Elimina lanzadores .desktop, entradas en mimeapps.list, autostart y datos/cachés de com.lyra.dev."
      echo "Conserva siempre ~/Documents/lyra."
      exit 0
      ;;
    *)
      echo "Opción desconocida: $arg" >&2
      exit 1
      ;;
  esac
done

DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
CACHE_HOME="${XDG_CACHE_HOME:-$HOME/.cache}"

APPS_DIR="$DATA_HOME/applications"
AUTOSTART_DIR="$CONFIG_HOME/autostart"
MIMEAPPS_FILE="$CONFIG_HOME/mimeapps.list"

run_or_preview() {
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "[dry-run] $*"
  else
    "$@"
  fi
}

echo "Limpiando integración con el sistema y datos de la app ($APP_ID)..."

# 1. Cerrar cualquier instancia activa de Lyra
for proc_name in Lyra lyra; do
  if command -v pgrep >/dev/null 2>&1 && pgrep -x "$proc_name" >/dev/null 2>&1; then
    echo "Cerrando instancia activa de $proc_name..."
    run_or_preview pkill -TERM -x "$proc_name" || true
  fi
done

if [ "$DRY_RUN" -eq 0 ]; then
  sleep 0.5
fi

# 2. Eliminar lanzadores .desktop de usuario relacionados con Lyra
if [ -d "$APPS_DIR" ]; then
  while IFS= read -r -d '' desktop_file; do
    echo "Eliminando lanzador: $desktop_file"
    run_or_preview rm -f "$desktop_file"
  done < <(find "$APPS_DIR" -maxdepth 1 \( -iname '*lyra*.desktop' -o -iname 'com.lyra.dev.desktop' \) -print0)
fi

# 3. Eliminar entradas de Lyra en mimeapps.list preservando el resto
if [ -f "$MIMEAPPS_FILE" ]; then
  if command -v python3 >/dev/null 2>&1; then
    MIMEAPPS_FILE="$MIMEAPPS_FILE" DRY_RUN="$DRY_RUN" python3 - <<'PY'
import os
path = os.environ["MIMEAPPS_FILE"]
dry = os.environ["DRY_RUN"] == "1"

with open(path, "r", encoding="utf-8", errors="replace") as f:
    raw = f.read()

out_lines = []
changed = False
for line in raw.splitlines():
    stripped = line.strip()
    if not stripped or stripped.startswith("#") or stripped.startswith("[") or "=" not in line:
        out_lines.append(line)
        continue
    mime, rhs = line.split("=", 1)
    trailing_semi = rhs.rstrip().endswith(";")
    tokens = [t.strip() for t in rhs.split(";") if t.strip()]
    kept = [
        t for t in tokens
        if not (t.lower().endswith(".desktop") and ("lyra" in t.lower() or t.lower() == "com.lyra.dev.desktop"))
    ]
    if len(kept) == len(tokens):
        out_lines.append(line)
        continue
    changed = True
    if not kept:
        continue
    joined = ";".join(kept) + (";" if trailing_semi else "")
    out_lines.append(f"{mime.rstrip()}={joined}")

if changed:
    if dry:
        print(f"[dry-run] Actualizar {path} eliminando entradas de Lyra")
    else:
        result = "\n".join(out_lines)
        if raw.endswith("\n") and result:
            result += "\n"
        with open(path, "w", encoding="utf-8") as f:
            f.write(result)
        print(f"Actualizado: {path}")
PY
  else
    echo "Aviso: python3 no está disponible; ejecuta 'Lyra --cleanup-user-data' para limpiar $MIMEAPPS_FILE."
  fi
fi

# 4. Eliminar entradas de autostart de Lyra
if [ -d "$AUTOSTART_DIR" ]; then
  while IFS= read -r -d '' autostart_file; do
    echo "Eliminando autostart: $autostart_file"
    run_or_preview rm -f "$autostart_file"
  done < <(find "$AUTOSTART_DIR" -maxdepth 1 \( -iname '*lyra*' -o -iname '*com.lyra.dev*' \) -print0)
fi

# 5. Eliminar configuración, datos de app y caché de WebView (NO toca ~/Documents/lyra)
for target_dir in "$CONFIG_HOME/$APP_ID" "$DATA_HOME/$APP_ID" "$CACHE_HOME/$APP_ID"; do
  if [ -n "${target_dir:-}" ] && [ -e "$target_dir" ]; then
    echo "Eliminando directorio: $target_dir"
    run_or_preview rm -rf "$target_dir"
  fi
done

# 6. Refrescar base de datos de escritorio
if [ -d "$APPS_DIR" ] && command -v update-desktop-database >/dev/null 2>&1; then
  echo "Actualizando base de datos de aplicaciones..."
  run_or_preview update-desktop-database "$APPS_DIR" || true
fi

echo ""
echo "Listo. Tus notas en ~/Documents/lyra NO fueron modificadas."
echo "Ahora puedes desinstalar el paquete del sistema con:"
echo "  Fedora/RHEL:   sudo dnf remove lyra"
echo "  Debian/Ubuntu: sudo apt remove lyra"
