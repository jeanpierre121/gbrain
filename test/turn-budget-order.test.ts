/**
 * Each layer of a user-prompt turn must outlast the one it waits on, or the
 * outer layer gives up first and the inner layer's work is thrown away: serve's
 * assembly budget, then the hook's IPC client timeout, then the hook's own
 * deadline, then the harness timeout that kills the hook.
 */
import { describe, expect, test } from 'bun:test';
import { TURN_CONTEXT_CLIENT_TIMEOUT_MS, TURN_CONTEXT_SERVER_BUDGET_MS } from '../src/core/context/resolve-ipc.ts';
import { TURN_BRIEF_CUTOFF_MS } from '../src/core/context/proactive-brief.ts';
import { USER_PROMPT_DEADLINE_MS } from '../src/commands/hook.ts';
import { CLAUDE_HOOK_DEFAULT_TIMEOUT_SECS } from '../src/core/bootstrap/host-specs.ts';

describe('user-prompt turn budgets', () => {
  test('brief work can continue until 800 ms and finishes before the server deadline', () => {
    expect(TURN_BRIEF_CUTOFF_MS).toBe(800);
    expect(TURN_BRIEF_CUTOFF_MS).toBeLessThan(TURN_CONTEXT_SERVER_BUDGET_MS);
  });
  test('server budget < client timeout < hook deadline < Claude Code hook timeout', () => {
    expect(TURN_CONTEXT_SERVER_BUDGET_MS).toBeLessThan(TURN_CONTEXT_CLIENT_TIMEOUT_MS);
    expect(TURN_CONTEXT_CLIENT_TIMEOUT_MS).toBeLessThan(USER_PROMPT_DEADLINE_MS);
    expect(USER_PROMPT_DEADLINE_MS).toBeLessThan(CLAUDE_HOOK_DEFAULT_TIMEOUT_SECS.UserPromptSubmit * 1000);
  });
});
