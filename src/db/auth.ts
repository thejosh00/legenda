/**
 * Who is calling.
 *
 * Not a security boundary — this runs on a home network or a single-user laptop. A
 * token names an actor (`you`, `agent:curator`) so that what the agent may do is
 * enforced by the server, and every write records who made it. The browser is `you`,
 * by a session cookie it gets in exchange for a `you` token.
 */
import type {Database} from 'bun:sqlite';
import {AppError, EXIT_USAGE} from '../core/errors.ts';
import {isActor, type Actor} from '../core/types.ts';
import {newSecret} from './ids.ts';

export interface Caller {
  actor: Actor;
}

export function createToken(db: Database, actor: string, now: string): string {
  if (!isActor(actor)) {
    throw new AppError(`an actor is "you" or "agent:<name>" (lowercase letters, digits, - and _), not "${actor}"`, EXIT_USAGE);
  }
  const token = `lg_${newSecret()}`;
  db.query('INSERT INTO tokens (token, actor, created) VALUES (?, ?, ?)').run(token, actor, now);
  return token;
}

export function callerForToken(db: Database, token: string): Caller | undefined {
  const row = db.query('SELECT actor FROM tokens WHERE token = ?').get(token) as {actor: string} | null;
  return row === null ? undefined : {actor: row.actor};
}

/** Who holds a token and since when — never the token itself, not even a prefix. */
export function listTokens(db: Database): Array<{actor: string; created: string}> {
  return db.query('SELECT actor, created FROM tokens ORDER BY created, actor').all() as Array<{actor: string; created: string}>;
}

/**
 * Stop an actor's tokens working, at once: every request looks its token up afresh.
 * Revoking `you` also ends every browser session, since each was minted from a `you`
 * token and is not tied to which one.
 */
export function revokeTokens(db: Database, actor: string): {tokens: number; sessions: number} {
  return db.transaction(() => {
    const tokens = db.query('DELETE FROM tokens WHERE actor = ?').run(actor).changes;
    const sessions = actor === 'you' ? db.query('DELETE FROM sessions').run().changes : 0;
    return {tokens, sessions};
  })();
}

/** A browser session ends this long after it was created, however much it is used. */
export const SESSION_LIFETIME_DAYS = 30;
export const SESSION_LIFETIME_SECONDS = SESSION_LIFETIME_DAYS * 24 * 60 * 60;

export function createSession(db: Database, now: string): string {
  const id = newSecret();
  db.query('INSERT INTO sessions (id, created) VALUES (?, ?)').run(id, now);
  return id;
}

export function callerForSession(db: Database, session: string, now: string): Caller | undefined {
  const row = db.query('SELECT created FROM sessions WHERE id = ?').get(session) as {created: string} | null;
  if (row === null) return undefined;
  const age = (Date.parse(now) - Date.parse(row.created)) / 1000;
  return Number.isNaN(age) || age >= SESSION_LIFETIME_SECONDS ? undefined : {actor: 'you'};
}

export function endSession(db: Database, session: string): void {
  db.query('DELETE FROM sessions WHERE id = ?').run(session);
}
