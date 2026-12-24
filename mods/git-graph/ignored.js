const REBUILDABLE = new Set([
  "node_modules", "target", "__pycache__", ".venv", "venv", ".next", ".turbo", ".gradle",
  ".pytest_cache", ".mypy_cache", ".ruff_cache", ".codegraph",
]);
const MAX_COMPARED = 50;

export function parseIgnored(text) {
  return String(text || "").split(/\r?\n/).filter(line => line.startsWith("!! ")).map(line => line.slice(3));
}

export function isRebuildable(entry) {
  return entry.endsWith("/") && REBUILDABLE.has(entry.slice(0, -1).split("/").pop());
}

export async function unsavedIgnored(git, path, mainRoot) {
  if (!mainRoot || !path) return ["ignored files"];
  const listed = await git(path, ["status", "--porcelain=v1", "--ignored=matching", "--untracked-files=all"]);
  if (listed === null) return ["ignored files"];
  const entries = parseIgnored(listed).filter(entry => !isRebuildable(entry));
  if (entries.length > MAX_COMPARED) return entries;
  const checks = await Promise.all(entries.map(async entry => {
    if (entry.endsWith("/")) return true;
    const args = ["hash-object", "--no-filters", "--", entry];
    const [own, main] = await Promise.all([git(path, args), git(mainRoot, args)]);
    return own === null || own.trim() === "" || own !== main;
  }));
  return entries.filter((_entry, index) => checks[index]);
}
