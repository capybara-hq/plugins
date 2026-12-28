/** Waits for `p`, or rejects with `message` after `ms`. */
export async function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The first version-looking token of a `--version` output (`2.1.325 (Claude Code)` → `2.1.325`). */
export function parseVersion(output: string): string | undefined {
  return /\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?/.exec(output)?.[0];
}

/** True when `version`'s numeric release is below `min` (`"2.1"`). */
export function olderThan(version: string, min: string): boolean {
  const [a = 0, b = 0, c = 0] = version.split(/[.-]/).map(Number);
  const [x = 0, y = 0, z = 0] = min.split(/[.-]/).map(Number);
  return a < x || (a === x && (b < y || (b === y && c < z)));
}

/** An ISO time from seconds or milliseconds since the epoch, or an ISO-ish string. */
export function isoTime(x: unknown): string | null {
  if (typeof x === "number" && Number.isFinite(x) && x > 0)
    return new Date(x < 1e12 ? x * 1000 : x).toISOString();
  if (typeof x === "string" && x.trim() !== "") {
    const t = Date.parse(x);
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
  }
  return null;
}

/** A percentage clamped to 0–100 with one decimal. */
export const percent = (x: number): number => Math.max(0, Math.min(100, Math.round(x * 10) / 10));

/** A short one-line summary of a tool input for an activity or request title. */
export function summarize(input: unknown, max = 200): string {
  if (input === undefined || input === null) return "";
  if (typeof input === "string") return input.slice(0, max);
  if (typeof input === "object") {
    const o = input as Record<string, unknown>;
    for (const k of ["command", "file_path", "path", "url", "pattern", "query", "description"]) {
      const v = o[k];
      if (typeof v === "string" && v !== "") return v.slice(0, max);
      if (Array.isArray(v) && v.every((p) => typeof p === "string"))
        return v.join(" ").slice(0, max);
    }
  }
  return JSON.stringify(input).slice(0, max);
}
