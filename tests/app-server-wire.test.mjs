import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';

for (const enabled of [false, true]) {
    test(`wire logging ${enabled ? 'writes only bounded protocol metadata' : 'performs no file IO when disabled'}`, async t => {
        // Capture writes in memory. Seed a full synthetic file to exercise rotation.
        const writes = [];
        const stats = t.mock.method(fs, 'statSync', () => ({ size: 8 * 1024 * 1024 }));
        const renames = t.mock.method(fs, 'renameSync', () => {});
        t.mock.method(fs, 'appendFileSync', (_path, data) => writes.push(data));
        syncBuiltinESMExports();
        const previous = process.env.ZCODE_WIRE_LOG;
        process.env.ZCODE_WIRE_LOG = enabled ? '1' : '0';
        t.after(() => {
            if (previous === undefined) delete process.env.ZCODE_WIRE_LOG;
            else process.env.ZCODE_WIRE_LOG = previous;
            t.mock.restoreAll();
            syncBuiltinESMExports();
        });
        const { runZcodeAppServerTurn } = await import(`../lib/zcode/app-server.js?wire=${enabled}`);
        assert.equal(stats.mock.callCount(), 0);

        const marker = 'synthetic-private-value';
        const diagnostics = [];
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {} });
        let receivedLines = 0;
        function receive(message) {
            receivedLines++;
            child.stdout.emit('data', JSON.stringify(message) + '\n');
        }
        let headerAnswer;
        child.stdin = { write(line) {
            const { id, method, params, result } = JSON.parse(line);
            if (method === undefined) {
                if (id === 101) headerAnswer = result;
            } else if (method === 'session/send') {
                assert.equal(params.content, marker);
                receive({ id: 101, method: 'interaction/requestProviderRuntimeHeaders', params: { authorization: marker } });
                receive({ id: marker, method: marker, params: { content: marker } });
                receive({ method: 'session/event', params: { type: 'model.streaming', payload: { delta: marker.repeat(2048) } } });
                receive({ id, error: { code: -32602, message: marker, data: { apiKey: marker } } });
            } else if (method === 'session/create') {
                receive({ id, result: { session: { sessionId: marker } } });
            } else {
                receive({ id, result: { refreshed: true, status: marker, receivedRevision: marker } });
            }
        } };
        await assert.rejects(runZcodeAppServerTurn({
            workspaceKey: marker, env: {}, spawn: () => child, terminateProcessTree() {},
            logger: record => diagnostics.push(record), planToken: () => marker,
        }, { updateParams: { apiKey: marker } }, { prompt: marker }), {
            code: 'ZCODE_UNKNOWN', message: /session\/send \(-32602\): synthetic-private-value/,
        });
        assert.equal(headerAnswer.requestAuth.apiKey, marker);
        assert.ok(!JSON.stringify(diagnostics).includes(marker));
        assert.equal(stats.mock.callCount(), Number(enabled));
        assert.equal(renames.mock.callCount(), Number(enabled));
        assert.equal(writes.length, enabled ? receivedLines : 0);
        if (!enabled) return;

        const records = writes.map(line => {
            assert.ok(line.length < 256);
            assert.ok(!line.includes(marker));
            const record = JSON.parse(line);
            assert.ok(Object.keys(record).every(k => ['time', 'kind', 'id', 'method', 'outcome', 'errorCode'].includes(k)));
            return record;
        });
        assert.ok(records.some(r => r.kind === 'event' && r.method === 'session/event'));
        assert.ok(records.some(r => r.kind === 'callback' && r.method === 'unknown' && !('id' in r)));
        assert.ok(records.some(r => r.kind === 'callback' && r.method === 'interaction/requestProviderRuntimeHeaders' && r.id === 101));
        assert.ok(records.some(r => r.kind === 'reply' && r.method === 'session/create' && r.outcome === 'ok'));
        assert.ok(records.some(r => r.kind === 'reply' && r.method === 'session/send' && r.outcome === 'error' && r.errorCode === -32602));
    });
}
