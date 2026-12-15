import * as assert from 'assert';
import { cleanCommitMessage, extractJsonResult, parseResponse } from '../parse';

const json = (fields: object) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, ...fields });

suite('parseResponse', () => {
    test('returns the result field', () => {
        assert.strictEqual(parseResponse(json({ result: 'feat: add login' })), 'feat: add login');
    });

    test('keeps the message body', () => {
        const message = 'fix(api): handle null user\n\nPreviously crashed when the session expired.';
        assert.strictEqual(parseResponse(json({ result: message })), message);
    });

    test('throws on is_error', () => {
        assert.throws(() => parseResponse(json({ is_error: true, result: 'Invalid API key' })), /Invalid API key/);
    });

    test('throws on error subtype', () => {
        assert.throws(() => parseResponse(json({ subtype: 'error_during_execution' })), /error_during_execution/);
    });

    test('throws when result is missing, never returns raw JSON', () => {
        assert.throws(() => parseResponse(json({ foo: 'bar' })), /Could not extract/);
    });

    test('falls back to plain text when output is not JSON', () => {
        assert.strictEqual(parseResponse('chore: bump deps'), 'chore: bump deps');
    });
});

suite('cleanCommitMessage', () => {
    test('extracts a fenced code block', () => {
        assert.strictEqual(cleanCommitMessage('Here you go:\n```text\nfeat: x\n\nbody\n```'), 'feat: x\n\nbody');
    });

    test('drops leading preamble lines only', () => {
        assert.strictEqual(
            cleanCommitMessage("Here's the commit message:\n\nfeat: x\n\nUpdate commit message parsing"),
            'feat: x\n\nUpdate commit message parsing',
        );
    });

    test('drops chained chatter ending in a colon', () => {
        assert.strictEqual(cleanCommitMessage('Sure! Based on the diff, here is a message:\nfix: y'), 'fix: y');
    });

    test('keeps real subjects that start like chatter', () => {
        assert.strictEqual(cleanCommitMessage('OK button misaligned on login form'), 'OK button misaligned on login form');
        assert.strictEqual(cleanCommitMessage('Sure-fire retry for uploads\n\nBody'), 'Sure-fire retry for uploads\n\nBody');
        assert.strictEqual(cleanCommitMessage('Based on review: rename helpers'), 'Based on review: rename helpers');
    });

    test('throws on empty message', () => {
        assert.throws(() => cleanCommitMessage('   \n'), /empty/);
    });

    test('rejects attempted tool calls', () => {
        assert.throws(() => cleanCommitMessage('<invoke name="Bash">\n<parameter name="command">touch x</parameter>\n</invoke>'), /tried to run a tool/);
    });
});

suite('extractJsonResult', () => {
    test('returns result or empty string', () => {
        assert.strictEqual(extractJsonResult(json({ result: ' oops ' })), 'oops');
        assert.strictEqual(extractJsonResult('not json'), '');
    });
});
