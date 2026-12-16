import * as vscode from 'vscode';

/**
 * Leveled log channel ("Claude Commit" in the Output panel).
 * Verbosity is controlled with "Developer: Set Log Level..." instead of an extension setting.
 */
export const log = vscode.window.createOutputChannel('Claude Commit', { log: true });
