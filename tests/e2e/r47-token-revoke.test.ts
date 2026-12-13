/**
 * R47: a token can be revoked and stops working at once; a `you` revoke ends browser
 * sessions; sessions expire after 30 days; an open event stream closes when its caller
 * no longer authenticates.
 */
import {afterEach, expect, test} from 'bun:test';
import {startInstance, type Instance} from '../helpers/instance.ts';

let lg: Instance;
afterEach(async () => {
  await lg.stop();
});

async function signIn(token: string): Promise<string> {
  const response = await fetch(`${lg.url}/api/session`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({token})});
  expect(response.status).toBe(200);
  return response.headers.get('set-cookie')!.split(';')[0]!;
}

const whoami = (headers: Record<string, string>) => fetch(`${lg.url}/api/whoami`, {headers});

test('a revoked agent token gets 401 on its next API call', async () => {
  lg = await startInstance();
  const bearer = {authorization: `Bearer ${lg.token('agent:curator')}`};
  expect((await whoami(bearer)).status).toBe(200);
  // an agent may not revoke (exit 3); only you can
  expect((await lg.j(['token', 'revoke', 'agent:curator'], {as: 'agent:curator'})).code).toBe(3);
  expect((await whoami(bearer)).status).toBe(200);
  const revoked = await lg.j(['token', 'revoke', 'agent:curator']);
  expect(revoked.code).toBe(0);
  expect(revoked.json).toMatchObject({ok: true, revoked: 1});
  expect((await whoami(bearer)).status).toBe(401);
  // your own token is untouched
  expect((await whoami({authorization: `Bearer ${lg.token('you')}`})).status).toBe(200);
});

test('revoking you ends a browser session minted from a you token', async () => {
  lg = await startInstance();
  const cookie = await signIn(lg.token('you'));
  expect((await whoami({cookie})).status).toBe(200);
  const revoked = await lg.j(['token', 'revoke', 'you']);
  expect(revoked.code).toBe(0);
  expect(revoked.json).toMatchObject({ok: true, revoked: 1, sessions_ended: 1});
  expect((await whoami({cookie})).status).toBe(401);
});

test('an open event stream closes when its caller is revoked', async () => {
  lg = await startInstance({recheckMs: 50});
  const bearer = {authorization: `Bearer ${lg.token('agent:curator')}`};
  const controller = new AbortController();
  const stream = await fetch(`${lg.url}/api/events`, {headers: bearer, signal: controller.signal});
  expect(stream.status).toBe(200);
  const reader = stream.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';
  while (!text.includes('event: hello')) text += decoder.decode((await reader.read()).value);

  expect((await lg.j(['token', 'revoke', 'agent:curator'])).code).toBe(0);
  // Read to the end, but give up after 2s rather than hang on a stream that never closes.
  const ended = (async () => {
    for (;;) {
      const {value, done} = await reader.read();
      if (done) return true;
      text += decoder.decode(value);
    }
  })();
  const closed = await Promise.race([ended, new Promise<false>(resolve => setTimeout(() => resolve(false), 2000))]);
  controller.abort();
  expect(closed).toBe(true);
  expect(text).toContain('event: signed-out');
});

test('a session older than 30 days gets 401', async () => {
  lg = await startInstance({now: '2026-09-12T15:00:00Z'});
  const cookie = await signIn(lg.token('you'));
  const maxAge = /Max-Age=(\d+)/.exec((await fetch(`${lg.url}/api/session`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({token: lg.token('you')})})).headers.get('set-cookie')!)?.[1];
  expect(Number(maxAge)).toBe(30 * 24 * 60 * 60);
  lg.clock.now = '2026-10-11T14:59:59Z'; // a second short of 30 days
  expect((await whoami({cookie})).status).toBe(200);
  lg.clock.now = '2026-10-12T15:00:00Z'; // 30 days on
  expect((await whoami({cookie})).status).toBe(401);
});
