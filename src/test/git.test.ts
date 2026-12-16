import * as assert from 'assert';
import * as vscode from 'vscode';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { changeSourceForArg, collectChanges, findRepositoryForArg, Repository } from '../git';
import { buildUserPrompt, MAX_DIFF_CHARS, MAX_LISTED_FILES } from '../prompt';

const repo = (fsPath: string): Repository => ({ rootUri: vscode.Uri.file(fsPath), inputBox: { value: '' } });

suite('findRepositoryForArg', () => {
    const outer = repo('/work/app');
    const nested = repo('/work/app/vendor/lib');
    const sibling = repo('/work/app-tools');
    const repos = [outer, nested, sibling];

    test('uses rootUri of a SourceControl (scm/title)', () => {
        assert.strictEqual(findRepositoryForArg(repos, { rootUri: vscode.Uri.file('/work/app-tools') }), sibling);
    });

    test('uses first resource of a resource group (scm/resourceGroup/inline)', () => {
        const group = { resourceStates: [{ resourceUri: vscode.Uri.file('/work/app/src/index.ts') }] };
        assert.strictEqual(findRepositoryForArg(repos, group), outer);
    });

    test('prefers the deepest nested repository', () => {
        assert.strictEqual(findRepositoryForArg(repos, vscode.Uri.file('/work/app/vendor/lib/a.ts')), nested);
    });

    test('does not match a sibling with a shared prefix', () => {
        assert.strictEqual(findRepositoryForArg([outer], vscode.Uri.file('/work/app-tools/a.ts')), undefined);
    });

    test('returns undefined for unknown arguments', () => {
        assert.strictEqual(findRepositoryForArg(repos, undefined), undefined);
        assert.strictEqual(findRepositoryForArg(repos, { resourceStates: [] }), undefined);
    });
});

suite('changeSourceForArg', () => {
    test('maps resource groups to the clicked group', () => {
        assert.strictEqual(changeSourceForArg({ id: 'index' }), 'staged');
        assert.strictEqual(changeSourceForArg({ id: 'workingTree' }), 'unstaged');
        assert.strictEqual(changeSourceForArg({ id: 'untracked' }), 'unstaged');
    });

    test('uses auto for the title bar, merge group and no argument', () => {
        assert.strictEqual(changeSourceForArg({ id: 'git', rootUri: vscode.Uri.file('/x') }), 'auto');
        assert.strictEqual(changeSourceForArg({ id: 'merge' }), 'auto');
        assert.strictEqual(changeSourceForArg(undefined), 'auto');
    });
});

suite('collectChanges (real git repository)', () => {
    let dir: string;
    const run = (...args: string[]) => execFileSync('git', args, { cwd: dir });
    const write = (file: string, content: string) => writeFileSync(path.join(dir, file), content);

    setup(() => {
        dir = mkdtempSync(path.join(os.tmpdir(), 'claude-commit-test-'));
        run('init', '-q');
        run('config', 'user.email', 'test@example.com');
        run('config', 'user.name', 'Test');
        run('config', 'commit.gpgsign', 'false');
        write('app.ts', 'one\n');
        write('package-lock.json', '{"v":1}\n');
        run('add', '.');
        run('commit', '-q', '-m', 'feat: initial commit');
    });

    teardown(() => rmSync(dir, { recursive: true, force: true }));

    test('works in a repository with no commits', async () => {
        rmSync(path.join(dir, '.git'), { recursive: true, force: true });
        run('init', '-q');
        const changes = await collectChanges(dir);
        assert.deepStrictEqual(changes.recentSubjects, []);
        assert.deepStrictEqual(changes.untracked.sort(), ['app.ts', 'package-lock.json']);
    });

    test('auto prefers staged changes and leaves lockfiles out of the diff', async () => {
        write('app.ts', 'two\n');
        write('package-lock.json', '{"v":2}\n');
        run('add', '.');
        write('unstaged.ts', 'x\n');

        const changes = await collectChanges(dir, 'auto');
        assert.strictEqual(changes.source, 'staged');
        assert.ok(changes.diff.includes('+two'));
        assert.ok(!changes.diff.includes('package-lock.json'));
        assert.ok(changes.stat.includes('package-lock.json'));
        assert.deepStrictEqual(changes.untracked, []);
        assert.deepStrictEqual(changes.recentSubjects, ['feat: initial commit']);
    });

    test('reports the current branch, or nothing when detached', async () => {
        run('switch', '-q', '-c', 'feature/ABC-123-login');
        write('app.ts', 'two\n');
        assert.strictEqual((await collectChanges(dir)).branch, 'feature/ABC-123-login');

        run('switch', '-q', '--detach');
        assert.strictEqual((await collectChanges(dir)).branch, '');
    });

    test('unstaged ignores staged changes and lists untracked files', async () => {
        write('app.ts', 'two\n');
        run('add', '.');
        write('app.ts', 'three\n');
        write('new.ts', 'x\n');

        const changes = await collectChanges(dir, 'unstaged');
        assert.strictEqual(changes.source, 'unstaged');
        assert.ok(changes.diff.includes('+three'));
        assert.ok(!changes.diff.includes('+two'));
        assert.deepStrictEqual(changes.untracked, ['new.ts']);
    });

    test('ignores colour and external diff tools from gitconfig', async () => {
        run('config', 'color.ui', 'always');
        run('config', 'color.diff', 'always');
        run('config', 'diff.external', '/usr/bin/false');
        write('app.ts', 'two\n');
        run('add', '.');

        const changes = await collectChanges(dir, 'staged');
        assert.ok(changes.diff.includes('+two'));
        for (const text of [changes.diff, changes.stat, ...changes.recentSubjects]) {
            assert.ok(!text.includes('\x1b'), `ANSI escape in: ${JSON.stringify(text)}`);
        }
    });

    test('collapses an unignored folder to one untracked entry', async () => {
        mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
        for (let i = 0; i < 50; i++) {
            write(path.join('node_modules', 'pkg', `f${i}.js`), '');
        }
        write('ünïcode.ts', 'x\n');

        const changes = await collectChanges(dir, 'unstaged');
        assert.deepStrictEqual(changes.untracked.sort(), ['node_modules/', 'ünïcode.ts']);
    });

    test('caps the --stat summary for huge change sets', async () => {
        for (let i = 0; i < MAX_LISTED_FILES + 50; i++) {
            write(`gen${i}.txt`, `${i}\n`);
        }
        run('add', '.');

        const changes = await collectChanges(dir, 'staged');
        const lines = changes.stat.trimEnd().split('\n');
        assert.ok(lines.length <= MAX_LISTED_FILES + 2, `stat has ${lines.length} lines`);
        assert.ok(/\d+ files changed/.test(lines[lines.length - 1]), 'totals line kept');
    });

    test('stat keeps long paths and non-ASCII names intact', async () => {
        const deep = path.join('src', 'components', 'very', 'deeply', 'nested', 'folder', 'structure');
        mkdirSync(path.join(dir, deep), { recursive: true });
        write(path.join(deep, 'SomeLongComponentName.tsx'), 'x\n');
        write('ünïcode.ts', 'x\n');
        run('add', '.');

        const changes = await collectChanges(dir, 'staged');
        assert.ok(changes.stat.includes('src/components/very/deeply/nested/folder/structure/SomeLongComponentName.tsx'), changes.stat);
        assert.ok(changes.stat.includes('ünïcode.ts'), changes.stat);
    });

    test('stops reading a huge diff just past the limit', async () => {
        write('big.txt', `${'x'.repeat(100)}\n`.repeat(5_000)); // ~500k characters
        run('add', '.');

        const changes = await collectChanges(dir, 'staged');
        assert.strictEqual(changes.diff.length, MAX_DIFF_CHARS + 1);
        assert.ok(buildUserPrompt(changes).includes(`[Diff truncated after`));
    });

    test('uses the given git executable', async () => {
        write('app.ts', 'two\n');
        run('add', '.');
        const gitPath = execFileSync('/bin/sh', ['-c', 'command -v git']).toString().trim();
        assert.ok((await collectChanges(dir, 'staged', gitPath)).diff.includes('+two'));
        await assert.rejects(collectChanges(dir, 'staged', path.join(dir, 'no-such-git')));
    });

    test('staged with nothing staged returns empty changes', async () => {
        write('app.ts', 'two\n');
        const changes = await collectChanges(dir, 'staged');
        assert.strictEqual(changes.source, 'staged');
        assert.strictEqual(changes.stat.trim(), '');
        assert.strictEqual(changes.diff.trim(), '');
    });
});
