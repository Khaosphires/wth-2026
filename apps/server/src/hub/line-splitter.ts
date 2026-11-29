import { StringDecoder } from 'node:string_decoder';

/** Longest line we keep while waiting for a newline. A full scan line is about 4 KB. */
export const MAX_LINE_CHARS = 64 * 1024;

/**
 * Turns arbitrary chunks of serial bytes into complete lines. Keeps a partial line until its newline
 * arrives; a partial line that grows past MAX_LINE_CHARS is dropped (counted in `overflows`) so a
 * hub that never sends a newline cannot eat memory.
 */
export class LineSplitter {
  overflows = 0;
  private buffer = '';
  private overflowing = false;
  private readonly decoder = new StringDecoder('utf8');

  /** Feed bytes or text; returns the complete lines (no newline, no trailing CR; empty lines omitted). */
  push(chunk: Uint8Array | string): string[] {
    const text = typeof chunk === 'string' ? chunk : this.decoder.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    const parts = (this.buffer + text).split('\n');
    this.buffer = parts.pop() ?? '';
    const lines: string[] = [];
    for (const part of parts) {
      if (this.overflowing) {
        // the tail of a line we already dropped
        this.overflowing = false;
        continue;
      }
      const line = part.endsWith('\r') ? part.slice(0, -1) : part;
      if (line.trim() !== '') lines.push(line);
    }
    if (this.buffer.length > MAX_LINE_CHARS) {
      this.overflows++;
      this.buffer = '';
      this.overflowing = true;
    }
    return lines;
  }

  /**
   * At end of stream: whatever is left is a truncated line. Returns it (or null if there is nothing, or if the
   * rest is the tail of an oversized line that was already dropped).
   */
  flush(): string | null {
    const rest = this.buffer + this.decoder.end();
    const dropping = this.overflowing;
    this.buffer = '';
    this.overflowing = false;
    return dropping || rest.trim() === '' ? null : rest;
  }
}
