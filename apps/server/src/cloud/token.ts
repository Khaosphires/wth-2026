import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { PUBLISH_TOKEN_ENV } from './publisher.js';

/** What a publish token may look like: 32 to 512 characters of letters, digits and `. _ ~ + / = -`. */
export const PUBLISH_TOKEN_PATTERN = /^[A-Za-z0-9._~+/=-]{32,512}$/;

export function isValidPublishToken(token: string): boolean {
  return PUBLISH_TOKEN_PATTERN.test(token);
}

/**
 * The publish token: a PRESENSE_PUBLISH_TOKEN already in `env` wins; otherwise the same variable from the
 * env file. Only that one variable is taken from the file (nothing else in it is loaded into the process),
 * and the file's text is never printed. Returns undefined when it is in neither place or the file cannot be read.
 */
export function readPublishToken(env: NodeJS.ProcessEnv, envFilePath: string): string | undefined {
  const fromEnv = env[PUBLISH_TOKEN_ENV];
  if (fromEnv !== undefined) return fromEnv;
  try {
    return parseEnv(readFileSync(envFilePath, 'utf8'))[PUBLISH_TOKEN_ENV];
  } catch {
    return undefined; // no file, or unreadable
  }
}
