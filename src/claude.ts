import * as vscode from 'vscode';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { access, stat } from 'fs/promises';
import { constants as fsConstants } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { log } from './log';
import { extractJsonResult, truncate } from './parse';

const execFileAsync = promisify(execFile);

const TIMEOUT_MS = 60_000;
const MAX_OUTPUT_CHARS = 10 * 1024 * 1024;

/**
 * The prompt contains repository content, which must never be able to trigger actions:
 * - `--tools ""`: no tools, so a prompt injection in the diff can't run anything.
 * - `--safe-mode`, `--setting-sources user`, `--strict-mcp-config`: no CLAUDE.md, hooks, plugins or
 *   MCP servers. Together with running outside the repository (see run), a cloned repo's
 *   `.claude/settings.json` hooks and CLAUDE.md are never loaded. Unlike `--bare`, login still works.
 * - `--system-prompt`: replaces the Claude Code agent prompt (about 3x cheaper per run).
 * - `--model=<value>` in one argument, so a model value can never be read as a separate flag.
 */
function claudeArgs(model: string, systemPrompt: string): string[] {
    return [
        '--print',
        `--model=${model}`,
        '--output-format', 'json',
        '--tools', '',
        '--no-session-persistence',
        '--safe-mode',
        '--setting-sources', 'user',
        '--strict-mcp-config',
        '--system-prompt', systemPrompt,
    ];
}

export const DEFAULT_MODEL = 'sonnet';

/** The `claude-commit.model` setting, trimmed; blank or non-string falls back to the default. */
export function normalizeModel(value: unknown): string {
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : DEFAULT_MODEL;
}

export interface RunOptions {
    claudePath: string;
    model: string;
    systemPrompt: string;
    prompt: string;
}

export class CancelledError extends Error {
    constructor() {
        super('Cancelled');
        this.name = 'CancelledError';
    }
}

export class ClaudeNotFoundError extends Error {
    constructor() {
        super('Claude CLI not found. Make sure Claude Code is installed and on your PATH, or set "claude-commit.claudePath" in your user settings.');
        this.name = 'ClaudeNotFoundError';
    }
}

async function isExecutableFile(filePath: string): Promise<boolean> {
    try {
        await access(filePath, fsConstants.X_OK);
        return (await stat(filePath)).isFile();
    } catch {
        return false;
    }
}

function expandHome(p: string): string {
    return p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p;
}

/** Searches the extension host's PATH. On macOS VS Code has already loaded the user's shell environment into it. */
async function findOnPath(): Promise<string | undefined> {
    for (const dir of (process.env.PATH || '').split(path.delimiter)) {
        if (dir && path.isAbsolute(dir)) {
            const candidate = path.join(dir, 'claude');
            if (await isExecutableFile(candidate)) {
                return candidate;
            }
        }
    }
    return undefined;
}

/**
 * Asks the user's shell. `-i` makes zsh/bash read .zshrc/.bashrc, where nvm and similar are usually set up;
 * plain `-l` is the fallback for rc files that misbehave when interactive.
 */
async function findViaShell(): Promise<string | undefined> {
    const shell = process.env.SHELL || '/bin/zsh';
    for (const flags of ['-ilc', '-lc']) {
        try {
            const pending = execFileAsync(shell, [flags, 'command -v claude'], { timeout: 10_000 });
            pending.child.stdin?.end(); // never let an interactive rc file wait for input
            const { stdout } = await pending;
            // rc files may print noise; the last line is the answer. Aliases (non-absolute) are ignored.
            const found = stdout.trim().split('\n').pop()?.trim() || '';
            log.debug(`${shell} ${flags} reports: ${found || '(nothing)'}`);
            if (path.isAbsolute(found) && await isExecutableFile(found)) {
                return found;
            }
        } catch (error) {
            log.debug(`${shell} ${flags} lookup failed: ${(error as Error).message}`);
        }
    }
    return undefined;
}

const COMMON_PATHS = (): string[] => [
    path.join(os.homedir(), '.claude', 'local', 'claude'),
    path.join(os.homedir(), '.local', 'bin', 'claude'),
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude',
    '/usr/bin/claude',
];

export async function findClaudePath(customPath: string): Promise<string> {
    if (customPath) {
        const expanded = expandHome(customPath);
        if (await isExecutableFile(expanded)) {
            return expanded;
        }
        throw new Error(`Custom Claude CLI path is not an executable file: ${customPath}`);
    }

    const found = await findOnPath() ?? await findViaShell();
    if (found) {
        return found;
    }

    for (const candidate of COMMON_PATHS()) {
        if (await isExecutableFile(candidate)) {
            return candidate;
        }
        log.debug(`Not found: ${candidate}`);
    }
    throw new ClaudeNotFoundError();
}

function costSuffix(stdout: string): string {
    try {
        const cost = JSON.parse(stdout)?.total_cost_usd;
        return typeof cost === 'number' ? `, cost $${cost.toFixed(4)}` : '';
    } catch {
        return '';
    }
}

export class ClaudeCli {
    private cached: { customPath: string; resolved: string } | undefined;

    clearCache(): void {
        this.cached = undefined;
    }

    /**
     * Resolves the CLI path once per configured value and caches it. The cached path is re-checked
     * (one cheap fs call) so a moved binary (nvm switch, reinstall) is found again without a reload.
     */
    async resolvePath(customPath: string | undefined): Promise<string> {
        const custom = customPath?.trim() || '';
        const cached = this.cached;
        if (cached && cached.customPath === custom && await isExecutableFile(cached.resolved)) {
            return cached.resolved;
        }
        const resolved = await findClaudePath(custom);
        log.info(`Using Claude CLI at ${resolved}`);
        this.cached = { customPath: custom, resolved };
        return resolved;
    }

    /**
     * Runs the CLI without a shell, feeding the user prompt on stdin. Resolves with raw stdout.
     * It runs in the temp directory, not the repository: everything it needs arrives on stdin,
     * and the repository's own Claude configuration must not be picked up.
     */
    run({ claudePath, model, systemPrompt, prompt }: RunOptions, token?: vscode.CancellationToken): Promise<string> {
        const args = claudeArgs(model, systemPrompt);
        const cwd = os.tmpdir();
        log.debug(`Running: ${claudePath} ${args.slice(0, -1).map(a => a === '' ? '""' : a).join(' ')} <system prompt> (cwd ${cwd}, prompt ${prompt.length} chars)`);
        log.trace(`Prompt:\n${prompt}`);

        return new Promise<string>((resolve, reject) => {
            if (token?.isCancellationRequested) {
                reject(new CancelledError());
                return;
            }

            const startTime = Date.now();
            const child = spawn(claudePath, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
            let stdout = '';
            let stderr = '';
            let settled = false;
            let timedOut = false;

            const settle = (action: () => void) => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                cancelSubscription?.dispose();
                action();
            };

            const timer = setTimeout(() => {
                timedOut = true;
                child.kill('SIGTERM');
            }, TIMEOUT_MS);

            const cancelSubscription = token?.onCancellationRequested(() => {
                log.info('Cancelled by user');
                child.kill('SIGTERM');
                settle(() => reject(new CancelledError()));
            });

            child.stdout.setEncoding('utf8');
            child.stderr.setEncoding('utf8');
            child.stdout.on('data', (chunk: string) => {
                stdout += chunk;
                if (stdout.length > MAX_OUTPUT_CHARS) {
                    child.kill('SIGTERM');
                    settle(() => reject(new Error('Claude CLI output exceeded 10 MB')));
                }
            });
            child.stderr.on('data', (chunk: string) => {
                stderr += chunk;
            });

            child.on('error', (error) => {
                settle(() => reject(new Error(`Failed to start Claude CLI (${claudePath}): ${error.message}`)));
            });

            child.on('close', (code, signal) => {
                log.debug(`Claude CLI exited with code ${code}, signal ${signal} after ${Date.now() - startTime}ms${costSuffix(stdout)}`);
                log.trace(`stdout: ${stdout || '(empty)'}`);
                log.trace(`stderr: ${stderr || '(empty)'}`);

                if (timedOut) {
                    settle(() => reject(new Error(`Claude CLI timed out after ${TIMEOUT_MS / 1000} seconds. Large diffs and slower models take longer; if it keeps happening, check that \`claude\` works in a terminal.`)));
                } else if (code !== 0) {
                    // The JSON result carries the readable message (e.g. an unknown model); stderr only a terse code.
                    const detail = extractJsonResult(stdout) || stderr.trim() || stdout.trim() || `signal ${signal}`;
                    settle(() => reject(new Error(`Claude CLI exited with code ${code}: ${truncate(detail, 500)}`)));
                } else if (!stdout.trim()) {
                    settle(() => reject(new Error('No output received from Claude CLI')));
                } else {
                    settle(() => resolve(stdout.trim()));
                }
            });

            // The child may exit before reading all of stdin (e.g. bad flags); ignore EPIPE, 'close' reports the real error.
            child.stdin.on('error', (error) => log.debug(`stdin error: ${error.message}`));
            child.stdin.end(prompt, 'utf8');
        });
    }
}
