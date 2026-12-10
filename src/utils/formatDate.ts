import { configStore } from "../store/configStore.ts";
import { t } from "../i18n/index.ts";

export function formatDisplayDateTime(dateInput: Date | number | string | null | undefined): string {
  if (dateInput == null) return t("common.notAvailable");
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(d.getTime())) return t("common.notAvailable");
  const day = d.getDate().toString().padStart(2, "0");
  const month = (d.getMonth() + 1).toString().padStart(2, "0");
  const year = d.getFullYear().toString().slice(-2);
  const hours = d.getHours().toString().padStart(2, "0");
  const minutes = d.getMinutes().toString().padStart(2, "0");
  if (configStore.getState().language === "en") {
    return `${month}/${day}/${year} ${hours}:${minutes}`;
  }
  return `${day}/${month}/${year} ${hours}:${minutes}`;
}
