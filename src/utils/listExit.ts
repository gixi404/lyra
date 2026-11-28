export interface RetainedExit {
  name: string;
  view: "active" | "paper";
  index: number;
}

export function includeRetainedExits(
  current: string[],
  retained: RetainedExit[],
  view: "active" | "paper",
): string[] {
  const output = [...current];
  const missing = retained.filter(item => item.view === view && !output.includes(item.name))
    .sort((a, b) => a.index - b.index);
  for (const item of missing) {
    output.splice(Math.min(item.index, output.length), 0, item.name);
  }
  return output;
}

export const listExitTransition = "transition-[opacity,transform,max-height,padding,border-color,background-color] duration-200 ease-out motion-reduce:transition-none";
export const listExitCollapsed = "opacity-0 -translate-y-1.5 scale-[0.98] max-h-0 py-0 border-transparent overflow-hidden pointer-events-none";
export const listExitVisible = "opacity-100 transform-none max-h-16";

export function isListPathExiting(path: string, exitingPaths: readonly string[]): boolean {
  return exitingPaths.some(exiting => path === exiting || path.startsWith(`${exiting}/`));
}

