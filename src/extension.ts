import * as vscode from 'vscode';
import { CancelledError, ClaudeCli, normalizeModel } from './claude';
import { changeSourceForArg, collectChanges, findRepositoryForArg, getGitAPI, GitAPI, Repository } from './git';
import { log } from './log';
import { parseResponse } from './parse';
import { buildSystemPrompt, buildUserPrompt, ChangeSource, hasChanges, SYSTEM_PROMPT } from './prompt';

const CONFIG_SECTION = 'claude-commit';

export function activate(context: vscode.ExtensionContext) {
    const claude = new ClaudeCli();
    let running = false;

    // One run at a time: a second click would start another CLI process and race to write the input box.
    const runOnce = async (arg?: unknown) => {
        if (running) {
            vscode.window.showInformationMessage('Claude Commit is already generating a message.');
            return;
        }
        running = true;
        try {
            await createCommitMessage(claude, arg);
        } finally {
            running = false;
        }
    };

    context.subscriptions.push(
        log,
        vscode.workspace.onDidChangeConfiguration((e) => {
            if (e.affectsConfiguration(`${CONFIG_SECTION}.claudePath`)) {
                log.debug('claudePath changed, clearing cached path');
                claude.clearCache();
            }
        }),
        vscode.commands.registerCommand('claude-commit.createCommitMessage', runOnce),
    );
}

export function deactivate() {}

async function createCommitMessage(claude: ClaudeCli, arg: unknown): Promise<void> {
    try {
        const gitApi = await getGitAPI();
        if (!gitApi) {
            vscode.window.showErrorMessage('Git extension not available');
            return;
        }

        const repo = findRepositoryForArg(gitApi.repositories, arg) ?? await pickRepository(gitApi);
        if (!repo) {
            return;
        }
        log.info(`Generating commit message for ${repo.rootUri.fsPath}`);

        const message = await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: 'Generating commit message with Claude CLI...',
            cancellable: true,
        }, (_progress, token) => generateMessage(claude, gitApi.git.path, repo.rootUri.fsPath, changeSourceForArg(arg), token));

        if (await confirmReplace(repo, message)) {
            repo.inputBox.value = message;
        }
    } catch (error) {
        if (error instanceof CancelledError) {
            return;
        }
        const message = error instanceof Error ? error.message : String(error);
        log.error(error instanceof Error ? error : message);
        const choice = await vscode.window.showErrorMessage(`Claude Commit: ${message}`, 'Show Log');
        if (choice === 'Show Log') {
            log.show(true);
        }
    }
}

async function generateMessage(claude: ClaudeCli, gitPath: string, repoPath: string, source: ChangeSource, token: vscode.CancellationToken): Promise<string> {
    // Scoped to the repository so folder-level settings in a multi-root workspace apply.
    const config = vscode.workspace.getConfiguration(CONFIG_SECTION, vscode.Uri.file(repoPath));
    const claudePath = await claude.resolvePath(config.get<string>('claudePath'));
    const model = normalizeModel(config.get('model'));

    const changes = await collectChanges(repoPath, source, gitPath || 'git');
    if (!hasChanges(changes)) {
        throw new Error(source === 'auto' ? 'No changes found (staged, unstaged or untracked)' : `No ${source} changes found`);
    }
    log.debug(`Using ${changes.source} changes: diff ${changes.diff.length} chars, ${changes.untracked.length} untracked files, ${changes.recentSubjects.length} recent subjects`);

    const systemPrompt = buildSystemPrompt(config.get('extraInstructions'));
    const extraFrom = systemPrompt === SYSTEM_PROMPT ? '' : ` with extra instructions from ${settingSource(config, 'extraInstructions')}`;
    log.info(`Using model ${model} (from ${settingSource(config, 'model')})${extraFrom}`);
    const output = await claude.run({ claudePath, model, systemPrompt, prompt: buildUserPrompt(changes) }, token);
    const message = parseResponse(output);
    log.debug(`Generated message:\n${message}`);
    return message;
}

/** Which settings level supplied a value (the most specific one wins in VS Code). */
function settingSource(config: vscode.WorkspaceConfiguration, key: string): string {
    const inspected = config.inspect(key);
    if (inspected?.workspaceFolderValue !== undefined) {
        return 'workspace folder settings';
    }
    if (inspected?.workspaceValue !== undefined) {
        return 'workspace settings';
    }
    if (inspected?.globalValue !== undefined) {
        return 'user settings';
    }
    return 'default';
}

async function pickRepository(gitApi: GitAPI): Promise<Repository | undefined> {
    const { repositories } = gitApi;
    if (repositories.length === 0) {
        vscode.window.showErrorMessage('No Git repository found');
        return undefined;
    }
    if (repositories.length === 1) {
        return repositories[0];
    }
    const selected = await vscode.window.showQuickPick(
        repositories.map(repo => ({ label: repo.rootUri.fsPath, repo })),
        { placeHolder: 'Select repository' },
    );
    return selected?.repo;
}

/** Asks before overwriting a message the user already typed. */
async function confirmReplace(repo: Repository, generated: string): Promise<boolean> {
    const existing = repo.inputBox.value.trim();
    if (!existing || existing === generated) {
        return true;
    }
    const choice = await vscode.window.showWarningMessage(
        'Replace the existing commit message?',
        { modal: true, detail: `Current:\n${existing}\n\nGenerated:\n${generated}` },
        'Replace',
    );
    return choice === 'Replace';
}
