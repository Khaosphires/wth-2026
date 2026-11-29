export interface Logger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

/**
 * Text from a peer (a TCP hub line, a WebSocket client, a parser error that quotes what it received) made safe
 * for one log line: cut to `max` characters, then JSON-quoted so no newline, ESC or other control character
 * survives. JSON leaves some characters as they are, so these are escaped too: DEL, the C1 controls (U+0080 to
 * U+009F, which include CSI), the Unicode line separators, and the bidi and invisible format characters
 * (U+061C, U+200B to U+200F, U+202A to U+202E, U+2066 to U+2069, U+FEFF) that could reorder or hide part of a line.
 */
export function quoteForLog(text: string, max = 200): string {
  const cut = text.length > max ? `${text.slice(0, max)}...` : text;
  return JSON.stringify(cut).replace(/[\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

const write = (level: string, msg: string): void => {
  process.stderr.write(`${new Date().toISOString()} ${level} ${msg}\n`);
};

export const consoleLogger: Logger = {
  info: (m) => write('INFO ', m),
  warn: (m) => write('WARN ', m),
  error: (m) => write('ERROR', m),
};

export const silentLogger: Logger = { info: () => {}, warn: () => {}, error: () => {} };

/** A logger that keeps lines in memory, for tests. */
export function memoryLogger(): Logger & { lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    info: (m) => void lines.push(`INFO ${m}`),
    warn: (m) => void lines.push(`WARN ${m}`),
    error: (m) => void lines.push(`ERROR ${m}`),
  };
}
