import * as assert from 'assert';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ClaudeCli, findClaudePath, normalizeModel } from '../claude';

suite('normalizeModel', () => {
    test('trims the setting and falls back to sonnet', () => {
        assert.strictEqual(normalizeModel(' haiku '), 'haiku');
        assert.strictEqual(normalizeModel('claude-opus-5-5'), 'claude-opus-5-5');
        assert.strictEqual(normalizeModel(''), 'sonnet');
        assert.strictEqual(normalizeModel(undefined), 'sonnet');
        assert.strictEqual(normalizeModel(42), 'sonnet');
    });
});

suite('Claude CLI path detection', () => {
    let root: string;
    let originalPath: string | undefined;

    /** Creates dir/<name>/claude as an executable file and returns its path. */
    const fakeClaude = (name: string): string => {
        const dir = path.join(root, name);
        mkdirSync(dir, { recursive: true });
        const file = path.join(dir, 'claude');
        writeFileSync(file, '#!/bin/sh\necho fake\n');
        chmodSync(file, 0o755);
        return file;
    };

    setup(() => {
        root = mkdtempSync(path.join(os.tmpdir(), 'claude-commit-path-'));
        originalPath = process.env.PATH;
    });

    teardown(() => {
        process.env.PATH = originalPath;
        rmSync(root, { recursive: true, force: true });
    });

    test('finds claude on the extension host PATH before asking a shell', async () => {
        const fake = fakeClaude('bin1');
        process.env.PATH = [path.join(root, 'missing'), path.dirname(fake), '/usr/bin'].join(path.delimiter);
        assert.strictEqual(await findClaudePath(''), fake);
    });

    test('uses a valid custom path and rejects an invalid one', async () => {
        const fake = fakeClaude('custom');
        assert.strictEqual(await findClaudePath(fake), fake);
        await assert.rejects(findClaudePath(path.join(root, 'nope')), /not an executable file/);
    });

    test('re-detects when the cached binary disappears', async () => {
        const first = fakeClaude('first');
        process.env.PATH = path.dirname(first);
        const cli = new ClaudeCli();
        assert.strictEqual(await cli.resolvePath(''), first);

        rmSync(first);
        const second = fakeClaude('second');
        process.env.PATH = path.dirname(second);
        assert.strictEqual(await cli.resolvePath(''), second);
    });
});
