import { twMerge } from "tailwind-merge";
import { configStore } from "../store/configStore.ts";
import { useTranslation } from "../i18n/index.ts";
import { themes } from "../utils/helpers.ts";
import type { Component } from "../utils/types.ts";

function NoFiles(): Component {
  const { t } = useTranslation();
  const { paperIsOpen } = configStore();
  const { isDay } = themes();

  return (
    <li
      className={twMerge(
        "w-full py-3.5 px-1 border-b text-left text-sm sm:text-[15px] select-none list-none",
        isDay ? "border-neutral-200/80 text-neutral-600" : "border-zinc-800/60 text-zinc-400"
      )}
    >
      {paperIsOpen ? t("explorer.nothingHere") : t("explorer.addFirstNote")}
    </li>
  );
}

export default NoFiles;
