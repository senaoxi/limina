import { expect, it } from 'vitest';
import { EndpointFailure } from '../daemon/endpoint';
import { failedStartup, startupReplyError } from '../daemon/startup';

it.each(['ready', 'contended'])('allows rediscovery after %s', (reply) => {
  expect(startupReplyError(reply)).toBeUndefined();
});

it.each([
  undefined,
  null,
  'unavailable',
  'unknown',
  {},
  { kind: 'startup-failed', code: 'permission-denied' },
  { kind: 'startup-failed', phase: 'listen-async', code: 'EACCES' },
  { kind: 'startup-failed', phase: 'unknown', code: 'timeout' },
  {
    kind: 'startup-failed',
    phase: 'directory',
    code: 'timeout',
    path: 'extra',
  },
])('downgrades old, absent or malformed startup reply %j', (reply) => {
  const failure = startupReplyError(reply);
  expect(failure).toMatchObject({ stage: 'startup', code: 'unavailable' });
  expect(failure).not.toHaveProperty('phase');
});

it('preserves typed publication timeouts and keeps child detail out of management JSON', () => {
  const reply = failedStartup(
    'publish-owner',
    new EndpointFailure('startup', 'timeout'),
  );
  const failure = startupReplyError(reply);
  expect(failure).toMatchObject({
    stage: 'startup',
    code: 'timeout',
    phase: 'publish-owner',
  });
  expect(failure?.toJSON()).toEqual(
    new EndpointFailure('startup', 'timeout').toJSON(),
  );
  expect(
    failedStartup('listen-sync', new Error('private fault detail')),
  ).toEqual({
    kind: 'startup-failed',
    phase: 'listen-sync',
    code: 'unavailable',
  });
});
