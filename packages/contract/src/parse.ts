import type { ZodError, ZodTypeAny, z } from 'zod';
import {
  ClientMessageSchema,
  HubLineSchema,
  ServerMessageSchema,
  type ClientMessage,
  type HubLine,
  type ServerMessage,
} from './schemas.js';

export interface ParseError {
  /**
   * - `empty`: blank line
   * - `not_text`: input was not a string, bytes or object
   * - `not_json`: text that is not JSON (including a truncated line)
   * - `invalid`: JSON that does not match the contract (see `issues`)
   */
  kind: 'empty' | 'not_text' | 'not_json' | 'invalid';
  message: string;
  issues?: string[];
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: ParseError };

const MAX_ISSUES = 5;

function issuesOf(err: ZodError): string[] {
  return err.issues.slice(0, MAX_ISSUES).map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`);
}

function validate<S extends ZodTypeAny>(schema: S, value: unknown): ParseResult<z.infer<S>> {
  try {
    const r = schema.safeParse(value);
    if (r.success) return { ok: true, value: r.data as z.infer<S> };
    const issues = issuesOf(r.error);
    return { ok: false, error: { kind: 'invalid', message: issues[0] ?? 'invalid', issues } };
  } catch (e) {
    return { ok: false, error: { kind: 'invalid', message: e instanceof Error ? e.message : 'validation failed' } };
  }
}

function parseText<S extends ZodTypeAny>(schema: S, text: string): ParseResult<z.infer<S>> {
  const trimmed = text.trim();
  if (trimmed === '') return { ok: false, error: { kind: 'empty', message: 'empty line' } };
  let json: unknown;
  try {
    json = JSON.parse(trimmed);
  } catch (e) {
    return { ok: false, error: { kind: 'not_json', message: e instanceof Error ? e.message : 'not JSON' } };
  }
  return validate(schema, json);
}

function parseAny<S extends ZodTypeAny>(schema: S, raw: unknown): ParseResult<z.infer<S>> {
  try {
    if (typeof raw === 'string') return parseText(schema, raw);
    if (raw instanceof Uint8Array) return parseText(schema, new TextDecoder().decode(raw));
    if (raw instanceof ArrayBuffer) return parseText(schema, new TextDecoder().decode(new Uint8Array(raw)));
    if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) return validate(schema, raw);
    return { ok: false, error: { kind: 'not_text', message: 'expected text, bytes or an object' } };
  } catch (e) {
    return { ok: false, error: { kind: 'not_text', message: e instanceof Error ? e.message : 'unreadable input' } };
  }
}

/**
 * Parse one hub line (section A). Returns a typed result; never throws, whatever the input is.
 * A truncated line comes back as `not_json`, never as a partial message.
 */
export function parseHubLine(line: string): ParseResult<HubLine> {
  if (typeof line !== 'string') return { ok: false, error: { kind: 'not_text', message: 'line is not a string' } };
  return parseText(HubLineSchema, line);
}

/** Parse a message the web app sent (section C). Accepts text, bytes (e.g. a ws Buffer) or an object. Never throws. */
export function parseClientMessage(raw: unknown): ParseResult<ClientMessage> {
  return parseAny(ClientMessageSchema, raw);
}

/** Parse a message the server sent (section B), for the web app and for tests. Never throws. */
export function parseServerMessage(raw: unknown): ParseResult<ServerMessage> {
  return parseAny(ServerMessageSchema, raw);
}
