import assert from 'node:assert/strict';
import { spawn as nodeSpawn } from 'node:child_process';
import { EventEmitter, getEventListeners } from 'node:events';
import test from 'node:test';

// Each case gets its own module-local pool and clock. All IO is scripted here.
process.env.ZCODE_WIRE_LOG = '0';
async function fixture(t) {
    const { AppServerPool, runZcodeAppServerTurn, probeZcodeAppServerSettings } = await import(`../lib/zcode/app-server.js?case=${encodeURIComponent(t.name)}`);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const children = [];
    const stoppedPids = [];
    const sent = [];
    const account = { updateParams: {} };
    const deps = key => ({
        workspaceKey: key, workspacePath: '.', env: {}, timeoutMs: 300_000, idleTimeoutMs: 1000,
        planToken: () => assert.fail('unexpected credential request'),
        spawn() {
            const child = new EventEmitter();
            Object.assign(child, { key, stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: null, stops: 0 });
            child.out = message => child.stdout.emit('data', JSON.stringify(message) + '\n');
            child.frame = text => child.out({ method: 'session/event', params: { type: 'model.streaming', payload: { delta: text } } });
            child.terminal = (status, errorMessage) => child.out({ method: 'session/event', params: { type: 'turn.terminal', status, errorMessage } });
            child.stdin = { write(line) {
                const { id, method, params } = JSON.parse(line);
                let result = {};
                if (method === 'provider/refreshRegistry') result = { refreshed: true };
                if (method === 'session/create') result = { session: { sessionId: key } };
                if (method === 'session/send') {
                    sent.push(params.content);
                    if (params.content === 'hold RPC') return;
                    if (params.content === 'retry' && sent.filter(s => s === 'retry').length === 1)
                        child.terminal('failed', 'user concurrency limit exceeded');
                    else if (params.content === 'fail') child.terminal('failed', 'scripted failure');
                    else if (params.content !== 'silent') {
                        child.frame(params.content);
                        child.terminal('success');
                    }
                }
                child.out({ id, result });
            } };
            child.kill = () => {};
            children.push(child);
            return child;
        },
        terminateProcessTree(child) { child.killed = true; child.stops++; stoppedPids.push(child.pid); },
    });
    const turn = (key, prompt = key, extra = {}) => runZcodeAppServerTurn(deps(key), account, { prompt, ...extra });
    const pool = new AppServerPool();
    const poolTurn = (key, prompt = key, extra = {}) => pool.runTurn(deps(key), account, { prompt, ...extra });
    return { turn, pool, poolTurn, children, sent, stoppedPids, probe: key => probeZcodeAppServerSettings(deps(key), account) };
}
const flush = () => new Promise(resolve => setImmediate(resolve));

test('adapter pool disposal closes idle sessions, aborts active turns, and rejects work after disposal', async t => {
    const { pool, poolTurn, children, stoppedPids } = await fixture(t);
    await poolTurn('idle');
    const active = poolTurn('active', 'hold RPC');
    await flush();
    const dispose = pool.dispose();
    await assert.rejects(active, { code: 'ABORTED' });
    await dispose;
    assert.deepEqual(children.map(child => child.stops), [1, 1]);
    assert.deepEqual(children.map(child => child.killed), [true, true]);
    assert.deepEqual(stoppedPids, [undefined, undefined]);
    await assert.rejects(poolTurn('later'), { code: 'ABORTED' });
    await pool.dispose();
});

const { AppServerPool } = await import('../lib/zcode/app-server.js?real-child');
const lifecycleAccount = { updateParams: {} };

test('plugin pool repeatedly configures and disposes a harmless real child process', async () => {
    for (let generation = 0; generation < 2; generation += 1) {
        const pool = new AppServerPool();
        let child;
        const deps = {
            workspaceKey: `real-${generation}`, workspacePath: '.', env: {}, idleTimeoutMs: 1000,
            planToken: () => '', nodePath: process.execPath, zcodeCjsPath: 'unused',
            spawn(command, args, options) {
                child = nodeSpawn(command, ['-e', 'setInterval(() => {}, 1000)'], options);
                return child;
            },
        };
        const running = pool.runTurn(deps, lifecycleAccount, { prompt: 'never sent', signal: new AbortController().signal });
        await new Promise(resolve => child ? setImmediate(resolve) : setTimeout(resolve, 5));
        const disposing = pool.dispose();
        await assert.rejects(running, { code: 'ABORTED' });
        await disposing;
        assert.notEqual(child.exitCode, null);
    }
});

test('repeated disposal calls share one teardown that waits for the child close event', async () => {
    const pool = new AppServerPool();
    let child;
    let closeSeen = false;
    const deps = {
        workspaceKey: 'real-shared', workspacePath: '.', env: {}, idleTimeoutMs: 1000,
        planToken: () => '', nodePath: process.execPath, zcodeCjsPath: 'unused',
        spawn(command, args, options) {
            child = nodeSpawn(command, ['-e', 'setInterval(() => {}, 1000)'], options);
            child.once('close', () => { closeSeen = true; });
            return child;
        },
    };
    const running = pool.runTurn(deps, lifecycleAccount, { prompt: 'never sent', signal: new AbortController().signal });
    await new Promise(resolve => child ? setImmediate(resolve) : setTimeout(resolve, 5));
    const first = pool.dispose();
    assert.equal(pool.dispose(), first);
    assert.equal(closeSeen, false, 'teardown must still be pending while the child is alive');
    await assert.rejects(running, { code: 'ABORTED' });
    await first;
    assert.equal(closeSeen, true, 'disposal resolves only after the OS closed the child');
    assert.equal(getEventListeners(child, 'close').length, 0, 'no listener outlives the child');
    await assert.rejects(pool.runTurn(deps, lifecycleAccount, { prompt: 'late' }), { code: 'ABORTED' });
});

test('disposal of a queued pool turn prevents a child from starting', async t => {
    const { pool, poolTurn, children } = await fixture(t);
    const owner = new AbortController();
    const active = poolTurn('same', 'hold RPC');
    const waiting = poolTurn('same', 'skip', { signal: owner.signal });
    await flush();
    const dispose = pool.dispose();
    await assert.rejects(active, { code: 'ABORTED' });
    await assert.rejects(waiting, { code: 'ABORTED' });
    await dispose;
    assert.equal(children.length, 1);
    assert.equal(children[0].stops, 1);
});

test('release detaches the signal and frame sink, and idle events cannot finish the next turn', async t => {
    const { turn, children } = await fixture(t);
    const owner = new AbortController();
    const frames = [];
    await turn('a', 'first', { signal: owner.signal, onFrame: f => frames.push(f.text) });
    const [child] = children;
    assert.equal(getEventListeners(owner.signal, 'abort').length, 0);
    owner.abort();
    child.frame('late');
    child.terminal('failed', 'late');
    const next = turn('a', 'silent');
    await flush();
    child.frame('second');
    child.terminal('success');
    t.mock.timers.tick(50);
    const result = await next;
    assert.deepEqual(frames, ['first']);
    assert.deepEqual(result.frames.map(f => f.text), ['second']);
    assert.equal(result.terminal, 'success');
    assert.equal(children.length, 1);
    assert.equal(child.stops, 0);
});

test('four idle slots, LRU refresh on reuse, exactly one eviction on overflow', async t => {
    const { turn, children } = await fixture(t);
    for (const key of ['a', 'b', 'c', 'd', 'a']) await turn(key);
    assert.deepEqual(children.map(c => c.stops), [0, 0, 0, 0]);
    await turn('e');
    assert.deepEqual(children.map(c => c.stops), [0, 1, 0, 0, 0]);
    t.mock.timers.tick(120_000);
    assert.deepEqual(children.map(c => c.stops), [1, 1, 1, 1, 1]);
});

test('cache pressure and the previous idle deadline leave an active checkout alone', async t => {
    const { turn, children } = await fixture(t);
    await turn('a');
    t.mock.timers.tick(119_999);
    const active = turn('a', 'silent');
    await flush();
    for (const key of ['b', 'c', 'd', 'e', 'f']) await turn(key);
    t.mock.timers.tick(1000);
    const [child] = children;
    assert.equal(child.stops, 0);
    child.terminal('success');
    t.mock.timers.tick(50);
    assert.equal((await active).terminal, 'success');
    assert.deepEqual(children.map(c => c.stops), [0, 1, 1, 0, 0, 0]);
});

test('idle stdout cannot renew the cache lease and stale expiry leaves a replacement alone', async t => {
    const { turn, children } = await fixture(t);
    await turn('a');
    t.mock.timers.tick(119_999);
    children[0].frame('late');
    t.mock.timers.tick(1);
    assert.equal(children[0].stops, 1);
    await turn('a');
    t.mock.timers.tick(60_000);
    children[1].exitCode = 1;
    children[1].emit('exit', 1);
    await turn('a');
    t.mock.timers.tick(60_000);
    await turn('a');
    assert.equal(children.length, 3);
    assert.equal(children[2].stops, 0);
});

test('same-key waiters run in order and skip turns cancelled in the queue', async t => {
    const { turn, children, sent } = await fixture(t);
    const owner = new AbortController();
    const active = turn('a', 'hold RPC', { signal: owner.signal });
    const waiting = new AbortController();
    const skipped = turn('a', 'skip', { signal: waiting.signal });
    const next = turn('a', 'next');
    await flush();
    assert.deepEqual(sent, ['hold RPC']);
    waiting.abort();
    owner.abort();
    // No time advances: abort must reject an outstanding RPC immediately.
    await assert.rejects(active, { code: 'ABORTED' });
    await assert.rejects(skipped, { code: 'ABORTED' });
    assert.equal((await next).terminal, 'success');
    assert.deepEqual(sent, ['hold RPC', 'next']);
    assert.deepEqual(children.map(c => c.stops), [1, 0]);
});

test('abort during retry backoff releases the key before the next retry', async t => {
    const { turn, children, sent } = await fixture(t);
    const owner = new AbortController();
    const active = turn('a', 'retry', { signal: owner.signal });
    const next = turn('a', 'next');
    await flush();
    owner.abort();
    await assert.rejects(active, { code: 'ABORTED' });
    await next;
    assert.deepEqual(sent, ['retry', 'next']);
    assert.deepEqual(children.map(c => c.stops), [1, 0]);
});

test('an in-process retry keeps ownership through backoff and caches the eventual success', async t => {
    const { turn, children, sent } = await fixture(t);
    const active = turn('a', 'retry');
    const next = turn('a', 'next');
    await flush();
    assert.deepEqual(sent, ['retry']);
    t.mock.timers.tick(3000);
    assert.equal((await active).terminal, 'success');
    await next;
    assert.deepEqual(sent, ['retry', 'retry', 'next']);
    assert.deepEqual(children.map(c => c.stops), [0]);
});

test('acknowledged send with no terminal is bounded by the turn deadline', async t => {
    const { turn, children } = await fixture(t);
    const active = turn('a', 'silent');
    await flush();
    t.mock.timers.tick(300_000);
    await assert.rejects(active, { code: 'TIMEOUT' });
    await turn('a');
    assert.deepEqual(children.map(c => c.stops), [1, 0]);
});

test('child exit during a pending RPC preserves the exit diagnostic and releases the key', async t => {
    const { turn, children } = await fixture(t);
    const active = turn('a', 'hold RPC');
    await flush();
    children[0].stderr.emit('data', 'scripted diagnostic');
    children[0].exitCode = 7;
    children[0].emit('exit', 7);
    await assert.rejects(active, { code: 'ZCODE_EXIT', message: /code 7.*scripted diagnostic/ });
    await turn('a');
    assert.equal(children.length, 2);
});

test('failed terminal returns its detail and only successful turns enter the cache', async t => {
    const { turn, probe, children } = await fixture(t);
    const result = await turn('a', 'fail');
    assert.equal(result.terminal, 'failed');
    assert.equal(result.errorMessage, 'scripted failure');
    await turn('a');
    await probe('a');
    await turn('a');
    assert.deepEqual(children.map(c => c.stops), [1, 0, 1]);
});
