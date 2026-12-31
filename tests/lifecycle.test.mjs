import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { JobScheduler } from '../mcp/swarm-scheduler.mjs';
import { MinimalWebSocket } from '../mcp/ws-server.mjs';

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('scheduler serializes jobs and only releases canceled lane after handler settles', async () => {
  const scheduler = new JobScheduler();
  let finishFirst;
  const first = scheduler.enqueue('first', () => new Promise((resolve) => { finishFirst = resolve; }), 1000);
  const second = scheduler.enqueue('second', () => 'second-result', 1000);
  await tick();
  const leaseId = scheduler.active.leaseId;
  assert.equal(scheduler.cancel('first', leaseId), true);
  assert.equal(scheduler.snapshot().active, 'first');
  assert.equal(scheduler.snapshot().queue[0], 'second');
  finishFirst('late result');
  await assert.rejects(first, /Gemini job canceled/);
  assert.equal(await second, 'second-result');
  assert.equal(scheduler.snapshot().active, null);
});

test('scheduler aborts timed out active work and preserves lane until settlement', async () => {
  const scheduler = new JobScheduler({ maxQueue: 1 });
  let finishFirst;
  let firstSignal;
  const first = scheduler.enqueue('slow', ({ signal }) => {
    firstSignal = signal;
    return new Promise((resolve) => { finishFirst = resolve; });
  }, 20);
  const second = scheduler.enqueue('next', () => 'next-result', 1000);
  await tick();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(firstSignal.aborted, true);
  assert.equal(scheduler.snapshot().active, 'slow');
  finishFirst('late result');
  await assert.rejects(first, /timed out/);
  assert.equal(await second, 'next-result');
});

test('scheduler bounds pending work and cancels queued work', async () => {
  const scheduler = new JobScheduler({ maxQueue: 1 });
  let finish;
  const first = scheduler.enqueue('active', () => new Promise((resolve) => { finish = resolve; }), 1000);
  const queued = scheduler.enqueue('queued', () => 'unreachable', 1000);
  assert.throws(() => scheduler.enqueue('overflow', () => null, 1000), /queue is full/);
  assert.equal(scheduler.cancel('queued'), true);
  await assert.rejects(queued, /canceled/);
  finish('done');
  assert.equal(await first, 'done');
});

test('expired queued deadline does not execute the job', async () => {
  const scheduler = new JobScheduler({ maxQueue: 1 });
  let finish;
  const active = scheduler.enqueue('active-deadline', () => new Promise((resolve) => { finish = resolve; }), 1000);
  let ran = false;
  const expired = scheduler.enqueue('expired', () => { ran = true; return 'unexpected'; }, 1000, Date.now() - 1);
  await assert.rejects(expired, /timed out/);
  finish('done');
  assert.equal(await active, 'done');
  assert.equal(ran, false);
});

test('websocket close event is emitted once for local and peer close', () => {
  const socket = new EventEmitter();
  socket.write = () => true;
  socket.end = () => {};
  const ws = new MinimalWebSocket(socket);
  let closeCount = 0;
  ws.on('close', () => { closeCount += 1; });
  ws.close();
  socket.emit('close');
  assert.equal(closeCount, 1);
});
