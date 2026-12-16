import * as vscode from 'vscode';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import * as path from 'path';
import { Changes, ChangeSource, MAX_DIFF_CHARS, MAX_LISTED_FILES } from './prompt';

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
 * Global options for every git call:
 * - `--no-optional-locks`: don't take .git/index.lock to refresh the index, so a `git commit` the user
 *   runs at the same moment can't fail with "index.lock exists" (VS Code's Git extension does the same).
 * - `core.quotePath=false`: non-ASCII file names as-is instead of "\303\274" escapes.
 */
const GLOBAL_FLAGS = ['--no-optional-locks', '-c', 'core.quotePath=false'];

/**
 * Neutralise user gitconfig that changes diff output: `color.diff=always` would put ANSI codes in the
 * prompt, and `diff.external` makes `git diff` run another tool (or fail).
 */
const DIFF_FLAGS = ['--no-color', '--no-ext-diff'];

/**
 * `--stat=1000`: without a terminal git fits the summary into 80 columns and shortens long paths to
 * ".../name.ts". `--stat-count` caps huge change sets; git prints "..." and keeps the totals line.
 */
const STAT_FLAGS = [...DIFF_FLAGS, '--stat=1000', `--stat-count=${MAX_LISTED_FILES}`];

/** The parts of the built-in Git extension's API (vscode.git, API v1) that this extension uses. */
export interface Repository {
    readonly rootUri: vscode.Uri;
    readonly inputBox: { value: string };
}

export interface GitAPI {
    /** The git executable VS Code's Git extension uses (honours the `git.path` setting). */
    readonly git: { readonly path: string };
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

class Git {
    constructor(private readonly gitPath: string, private readonly cwd: string) {}

    async run(args: string[]): Promise<string> {
        const { stdout } = await execFileAsync(this.gitPath, [...GLOBAL_FLAGS, ...args], { cwd: this.cwd, maxBuffer: GIT_MAX_BUFFER });
        return stdout;
    }

    /**
     * Reads at most `maxChars + 1` characters and then stops git, so a huge diff costs no more than
     * the part that is used (the extra character tells truncateDiff that there was more).
     */
    runCapped(args: string[], maxChars: number): Promise<string> {
        return new Promise((resolve, reject) => {
            const child = spawn(this.gitPath, [...GLOBAL_FLAGS, ...args], { cwd: this.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
            let stdout = '';
            let stderr = '';
            let stopped = false;

            child.stdout.setEncoding('utf8');
            child.stderr.setEncoding('utf8');
            child.stdout.on('data', (chunk: string) => {
                if (stopped) {
                    return;
                }
                stdout += chunk;
                if (stdout.length > maxChars) {
                    stopped = true;
                    stdout = stdout.slice(0, maxChars + 1);
                    child.kill();
                }
            });
            child.stderr.on('data', (chunk: string) => {
                stderr += chunk;
            });
            child.on('error', reject);
            child.on('close', (code) => {
                if (stopped || code === 0) {
                    resolve(stdout);
                } else {
                    reject(new Error(`git ${args[0]} failed with code ${code}: ${stderr.trim()}`));
                }
            });
        });
    }
}

async function recentSubjects(git: Git): Promise<string[]> {
    try {
        // --no-show-signature: with log.showSignature set, GPG output would be mixed into the subjects.
        const output = await git.run(['log', `-n${RECENT_SUBJECTS}`, '--no-merges', '--no-show-signature', '--no-color', '--format=%s']);
        return output.split('\n').map(s => s.trim()).filter(Boolean);
    } catch {
        return []; // e.g. a repository with no commits yet
    }
}

async function currentBranch(git: Git): Promise<string> {
    try {
        return (await git.run(['branch', '--show-current'])).trim(); // '' when HEAD is detached
    } catch {
        return '';
    }
}

/**
 * Collects the changes to describe. With 'auto', staged changes win if there are any;
 * otherwise the unstaged diff plus untracked file names are used.
 */
export async function collectChanges(cwd: string, source: ChangeSource = 'auto', gitPath = 'git'): Promise<Changes> {
    const git = new Git(gitPath, cwd);
    const subjects = recentSubjects(git);
    const branch = currentBranch(git);

    if (source !== 'unstaged') {
        const stat = await git.run(['diff', '--cached', ...STAT_FLAGS]);
        if (stat.trim() || source === 'staged') {
            const diff = await git.runCapped(['diff', '--cached', ...DIFF_FLAGS, ...DIFF_PATHSPEC], MAX_DIFF_CHARS);
            return { source: 'staged', stat, diff, untracked: [], recentSubjects: await subjects, branch: await branch };
        }
    }

    const [stat, diff, untrackedOutput] = await Promise.all([
        git.run(['diff', ...STAT_FLAGS]),
        git.runCapped(['diff', ...DIFF_FLAGS, ...DIFF_PATHSPEC], MAX_DIFF_CHARS),
        // --directory: an unignored folder (e.g. node_modules/) is one entry, not thousands.
        // -z: NUL-separated and unquoted, so non-ASCII names come through as-is.
        git.run(['ls-files', '--others', '--exclude-standard', '--directory', '--no-empty-directory', '-z']),
    ]);
    const untracked = untrackedOutput.split('\0').filter(Boolean);
    return { source: 'unstaged', stat, diff, untracked, recentSubjects: await subjects, branch: await branch };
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
