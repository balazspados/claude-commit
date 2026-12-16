// Pure functions for turning Claude CLI output into a commit message. No VS Code dependency.

/**
 * Chatter like "Here's the commit message:" or "Sure! Based on the diff, here is a message:".
 * Only lines ending in a colon match, so real subjects such as "OK button misaligned" survive.
 */
const PREAMBLE_PATTERN = /^\s*(here'?s|here is|based on|sure|certainly|okay|ok)\b.*:\s*$/i;
const TOOL_CALL_PATTERN = /<(invoke|function_calls|antml:invoke)\b/;

export function truncate(text: string, max: number): string {
    return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Returns the `result` field of a Claude CLI JSON response, or '' if there is none. */
export function extractJsonResult(output: string): string {
    try {
        const parsed = JSON.parse(output);
        return typeof parsed?.result === 'string' ? parsed.result.trim() : '';
    } catch {
        return '';
    }
}

/** Parses `claude --output-format json` output. Throws on error responses or unexpected shapes. */
export function parseResponse(output: string): string {
    let parsed: unknown;
    try {
        parsed = JSON.parse(output);
    } catch {
        return cleanCommitMessage(output);
    }

    if (typeof parsed === 'string') {
        return cleanCommitMessage(parsed);
    }

    if (parsed && typeof parsed === 'object') {
        const response = parsed as { is_error?: unknown; subtype?: unknown; result?: unknown };
        const isError = response.is_error === true
            || (typeof response.subtype === 'string' && response.subtype.startsWith('error'));
        if (isError) {
            throw new Error(`Claude returned an error: ${truncate(String(response.result ?? response.subtype), 500)}`);
        }
        if (typeof response.result === 'string') {
            return cleanCommitMessage(response.result);
        }
    }

    throw new Error('Could not extract commit message from Claude response. Check the Claude Commit output for details.');
}

/** Strips code fences and leading chatter, keeping the full message (subject and body). */
export function cleanCommitMessage(text: string): string {
    let message = text.trim();

    const fenced = message.match(/```[^\n]*\n([\s\S]*?)\n?```/);
    if (fenced) {
        message = fenced[1].trim();
    } else {
        const lines = message.split('\n');
        while (lines.length > 0 && (lines[0].trim() === '' || PREAMBLE_PATTERN.test(lines[0]))) {
            lines.shift();
        }
        message = lines.join('\n').trim();
    }

    if (!message) {
        throw new Error('Claude returned an empty commit message');
    }
    // Tools are disabled, so an attempted tool call arrives as text. That usually means the diff
    // contains instructions aimed at Claude (prompt injection); never put it in the commit box.
    if (TOOL_CALL_PATTERN.test(message)) {
        throw new Error('Claude tried to run a tool instead of writing a commit message. The diff may contain instructions aimed at the AI; review your changes.');
    }
    return message;
}
