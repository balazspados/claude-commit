import * as assert from 'assert';
import { bulletList, buildUserPrompt, Changes, hasChanges, truncateDiff } from '../prompt';

const changes = (overrides: Partial<Changes> = {}): Changes => ({
    source: 'staged', stat: '', diff: '', untracked: [], recentSubjects: [], ...overrides,
});

suite('prompt', () => {
    test('hasChanges counts stat, diff and untracked files', () => {
        assert.strictEqual(hasChanges(changes()), false);
        assert.strictEqual(hasChanges(changes({ untracked: ['new.ts'] })), true);
        assert.strictEqual(hasChanges(changes({ stat: ' package-lock.json | 10 +-' })), true);
    });

    test('includes stat, diff, untracked files and recent subjects', () => {
        const prompt = buildUserPrompt(changes({
            source: 'unstaged',
            stat: ' src/x.ts | 2 +-',
            diff: 'diff --git a/src/x.ts b/src/x.ts',
            untracked: ['src/new.ts'],
            recentSubjects: ['feat(api): add login'],
        }));
        assert.ok(prompt.includes('Summary of unstaged changes:\n src/x.ts | 2 +-'));
        assert.ok(prompt.includes('diff --git a/src/x.ts b/src/x.ts'));
        assert.ok(prompt.includes('- src/new.ts'));
        assert.ok(prompt.includes('- feat(api): add login'));
    });

    test('explains when only lockfiles changed', () => {
        const prompt = buildUserPrompt(changes({ stat: ' package-lock.json | 10 +-' }));
        assert.ok(prompt.includes('only lockfiles or generated files changed'));
    });

    test('caps file lists with a count of the rest', () => {
        assert.strictEqual(bulletList(['a', 'b'], 5), '- a\n- b');
        assert.strictEqual(bulletList(['a', 'b', 'c', 'd'], 2), '- a\n- b\n- …and 2 more');
        const prompt = buildUserPrompt(changes({ untracked: Array.from({ length: 1000 }, (_, i) => `f${i}`) }));
        assert.ok(prompt.includes('- …and 800 more'));
        assert.ok(!prompt.includes('- f999'));
    });

    test('truncates long diffs at a line boundary', () => {
        const diff = Array.from({ length: 100 }, (_, i) => `+line ${i}`).join('\n');
        const result = truncateDiff(diff, 50);
        assert.ok(result.startsWith('+line 0\n'));
        assert.ok(/\+line \d+\n\n\[Diff truncated after \d+ characters\. See the summary above/.test(result));
        assert.ok(!result.includes('every changed file'), 'must not claim the capped summary is complete');
        assert.strictEqual(truncateDiff('short', 50), 'short');
    });
});
