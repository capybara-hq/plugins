/** Calls `onLine` with every line of a stream (lines over `maxBytes` are dropped). */
export function readLines(
  stream: NodeJS.ReadableStream,
  onLine: (line: string) => void,
  maxBytes = 32 * 1024 * 1024,
  onLoss?: () => void,
): void {
  let buf = "";
  let skipping = false;
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    let rest = chunk;
    for (;;) {
      const nl = rest.indexOf("\n");
      if (nl < 0) {
        if (!skipping) buf += rest;
        if (buf.length > maxBytes) {
          buf = "";
          skipping = true;
          onLoss?.();
        }
        return;
      }
      const line = skipping ? "" : buf + rest.slice(0, nl);
      const wasSkipping = skipping;
      buf = "";
      skipping = false;
      rest = rest.slice(nl + 1);
      if (wasSkipping || line.trim() === "") continue;
      try {
        onLine(line);
      } catch {
        // A line the driver could not handle never takes the daemon down.
        onLoss?.();
      }
    }
  });
}

/** The last non-empty line of a CLI's output, cut to `max` characters (for a turn's error). */
export function lastLine(text: string, max = 500): string {
  const lines = text.split("\n").map((l) => l.trim());
  const line = lines.filter((l) => l !== "").at(-1) ?? text.trim();
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
}

/** Keeps the last `max` characters written to a stream (an agent's stderr, for error messages). */
export function tail(stream: NodeJS.ReadableStream, max = 4096): () => string {
  let text = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    text = (text + chunk).slice(-max);
  });
  return () => text.trim();
}

/** ACP failure detail: retain only the last KiB, never a partial code point. */
export function acpStderr(stream: NodeJS.ReadableStream): () => string {
  let bytes = Buffer.alloc(0);
  let clipped = false;
  stream.on("data", (chunk: Buffer) => {
    clipped ||= bytes.length + chunk.length > 1024;
    bytes = Buffer.from(Buffer.concat([bytes, chunk]).subarray(-1024));
  });
  return () => {
    let i = 0;
    while (((bytes[i] ?? 0) & 0xc0) === 0x80) i++;
    // Streaming decode leaves a truncated final code point in the decoder.
    const text = new TextDecoder().decode(bytes.subarray(i), { stream: true });
    // A clipped first word may be the tail of a credential whose marker fell
    // outside the buffer. Discard it before matching the remaining full tokens.
    const safe = clipped
      ? text
          .replace(/^(?:bearer|earer|arer|rer|er|r)?[ \t]+\S+/i, "[redacted]")
          .replace(/^[a-zA-Z0-9_+.=/-]+/, "[redacted]")
      : text;
    return lastLine(safe, 1024)
      .replace(/Bearer\s+[^\s]+/gi, "[redacted]")
      .replace(/(?:sk-|gh[pousr]_|github_pat_)[A-Za-z0-9_.-]+/gi, "[redacted]");
  };
}
