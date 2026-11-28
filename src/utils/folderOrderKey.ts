/** Keep the root order separate from a physical folder literally named "$top". */
export function folderOrderKey(parent: string): string {
  return parent === "$top" ? "$top/" : parent || "$top";
}

export function folderOrderParent(key: string): string {
  if (key === "$top") return "";
  return key === "$top/" ? "$top" : key;
}
