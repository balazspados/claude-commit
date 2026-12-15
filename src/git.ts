import * as vscode from 'vscode';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as path from 'path';
import { Changes, ChangeSource, MAX_LISTED_FILES } from './prompt';

const execFileAsync = promisify(execFile);
const GIT_MAX_BUFFER = 50 * 1024 * 1024;
const RECENT_SUBJECTS = 10;

/**
 * Left out of the diff (they still appear in the --stat summary): large, machine-written,
 * and they say little about intent.
 */
export const EXCLUDED_FROM_DIFF = [
    '**/package-lock.json',
    '**/npm-shrinkwrap.json',
    '**/yarn.lock',
    '**/pnpm-lock.yaml',
    '**/bun.lockb',
    '**/Cargo.lock',
    '**/poetry.lock',
    '**/Pipfile.lock',
    '**/uv.lock',
    '**/Gemfile.lock',
    '**/composer.lock',
    '**/go.sum',
    '**/packages.lock.json',
    '**/.terraform.lock.hcl',
    '**/*.min.js',
    '**/*.min.css',
    '**/*.map',
];

const DIFF_PATHSPEC = ['--', '.', ...EXCLUDED_FROM_DIFF.map(p => `:(exclude,glob)${p}`)];

/**
 * Neutralise user gitconfig that changes diff output: `color.diff=always` would put ANSI codes in the
 * prompt, and `diff.external` makes `git diff` run another tool (or fail).
 */
const DIFF_FLAGS = ['--no-color', '--no-ext-diff'];
/** Caps the --stat summary for huge change sets; git prints "..." and still ends with the totals line. */
const STAT_FLAGS = [...DIFF_FLAGS, '--stat', `--stat-count=${MAX_LISTED_FILES}`];

/** The parts of the built-in Git extension's API (vscode.git, API v1) that this extension uses. */
export interface Repository {
    readonly rootUri: vscode.Uri;
    readonly inputBox: { value: string };
}

export interface GitAPI {
    readonly repositories: Repository[];
}

interface GitExtension {
    getAPI(version: 1): GitAPI;
}

export async function getGitAPI(): Promise<GitAPI | undefined> {
    const extension = vscode.extensions.getExtension<GitExtension>('vscode.git');
    if (!extension) {
        return undefined;
    }
    const exports = extension.isActive ? extension.exports : await extension.activate();
    return exports?.getAPI(1);
}

async function git(args: string[], cwd: string): Promise<string> {
    const { stdout } = await execFileAsync('git', args, { cwd, maxBuffer: GIT_MAX_BUFFER });
    return stdout;
}

async function recentSubjects(cwd: string): Promise<string[]> {
    try {
        // --no-show-signature: with log.showSignature set, GPG output would be mixed into the subjects.
        const output = await git(['log', `-n${RECENT_SUBJECTS}`, '--no-merges', '--no-show-signature', '--no-color', '--format=%s'], cwd);
        return output.split('\n').map(s => s.trim()).filter(Boolean);
    } catch {
        return []; // e.g. a repository with no commits yet
    }
}

/**
 * Collects the changes to describe. With 'auto', staged changes win if there are any;
 * otherwise the unstaged diff plus untracked file names are used.
 */
export async function collectChanges(cwd: string, source: ChangeSource = 'auto'): Promise<Changes> {
    const subjects = recentSubjects(cwd);

    if (source !== 'unstaged') {
        const stat = await git(['diff', '--cached', ...STAT_FLAGS], cwd);
        if (stat.trim() || source === 'staged') {
            const diff = await git(['diff', '--cached', ...DIFF_FLAGS, ...DIFF_PATHSPEC], cwd);
            return { source: 'staged', stat, diff, untracked: [], recentSubjects: await subjects };
        }
    }

    const [stat, diff, untrackedOutput] = await Promise.all([
        git(['diff', ...STAT_FLAGS], cwd),
        git(['diff', ...DIFF_FLAGS, ...DIFF_PATHSPEC], cwd),
        // --directory: an unignored folder (e.g. node_modules/) is one entry, not thousands.
        // -z: NUL-separated and unquoted, so non-ASCII names come through as-is.
        git(['ls-files', '--others', '--exclude-standard', '--directory', '--no-empty-directory', '-z'], cwd),
    ]);
    const untracked = untrackedOutput.split('\0').filter(Boolean);
    return { source: 'unstaged', stat, diff, untracked, recentSubjects: await subjects };
}

/**
 * The inline button on a resource group describes that group: 'index' is Staged Changes,
 * 'workingTree' and 'untracked' are unstaged. Anything else (the title bar button,
 * the merge group, the command palette) uses 'auto'.
 */
export function changeSourceForArg(arg: unknown): ChangeSource {
    const id = (arg as { id?: unknown } | undefined)?.id;
    if (id === 'index') {
        return 'staged';
    }
    if (id === 'workingTree' || id === 'untracked') {
        return 'unstaged';
    }
    return 'auto';
}

/**
 * Finds the repository for the SCM menu argument:
 * a SourceControl (scm/title, has rootUri) or a SourceControlResourceGroup (scm/resourceGroup/inline).
 * With nested repositories the deepest matching root wins.
 */
export function findRepositoryForArg<R extends Repository>(repositories: readonly R[], arg: unknown): R | undefined {
    const target = targetUri(arg);
    if (!target) {
        return undefined;
    }

    const targetPath = target.fsPath;
    let best: R | undefined;
    for (const repo of repositories) {
        const root = repo.rootUri.fsPath;
        const prefix = root.endsWith(path.sep) ? root : root + path.sep;
        const matches = targetPath === root || targetPath.startsWith(prefix);
        if (matches && (!best || root.length > best.rootUri.fsPath.length)) {
            best = repo;
        }
    }
    return best;
}

function targetUri(arg: unknown): vscode.Uri | undefined {
    if (arg instanceof vscode.Uri) {
        return arg;
    }
    const candidate = arg as { rootUri?: unknown; resourceStates?: { resourceUri?: unknown }[] } | undefined;
    if (candidate?.rootUri instanceof vscode.Uri) {
        return candidate.rootUri;
    }
    const resourceUri = candidate?.resourceStates?.[0]?.resourceUri;
    return resourceUri instanceof vscode.Uri ? resourceUri : undefined;
}
