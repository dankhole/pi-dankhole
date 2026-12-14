/**
 * A TUI worktree launch acknowledges setup without waiting; the same ID
 * receives the settled result. Outside the TUI, startup failure still rejects
 * the tool call (#179), so it isn't mistaken for a worker's response.
 */

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentSession, type ExtensionAPI, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as AgentRunnerModule from "../../src/workers/agent-runner.js";
import type * as WorktreeModule from "../../src/workers/worktree.js";
import { flush, makePi, ctx as mockContext, textOf } from "./helpers/boot-extension.js";

vi.mock("../../src/workers/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof AgentRunnerModule>("../../src/workers/agent-runner.js");
  return { ...actual, runAgent: vi.fn() };
});

vi.mock("../../src/workers/worktree.js", async () => {
  const actual = await vi.importActual<typeof WorktreeModule>("../../src/workers/worktree.js");
  return { ...actual, createWorktree: vi.fn(() => undefined), cleanupWorktree: vi.fn(async () => ({ hasChanges: false })) };
});

import { runAgent } from "../../src/workers/agent-runner.js";
import subagentsExtension from "../../src/workers/index.js";
import { cleanupWorktree, createWorktree } from "../../src/workers/worktree.js";

function boot() {
  const tools = new Map<string, any>();
  const pi = {
    registerMessageRenderer: vi.fn(),
    registerTool: vi.fn((t: any) => tools.set(t.name, t)),
    registerCommand: vi.fn(),
    registerEntryRenderer: vi.fn(),
    registerFlag: vi.fn(),
    getFlag: vi.fn(),
    on: vi.fn(),
    events: { emit: vi.fn(), on: vi.fn(() => vi.fn()) },
    appendEntry: vi.fn(),
    sendMessage: vi.fn(),
  } as any;
  subagentsExtension(pi);
  return tools;
}

let cwd: string;
let originalCwd: string;
let originalAgentDir: string | undefined;
let originalHome: string | undefined;

function ctx() {
  return {
    hasUI: false,
    ui: { setStatus: vi.fn(), setWidget: vi.fn(), notify: vi.fn() },
    cwd,
    model: undefined,
    modelRegistry: { find: vi.fn(), getAvailable: vi.fn(() => []) },
    sessionManager: { getSessionId: vi.fn(() => "s1"), getBranch: vi.fn(() => []) },
    getSystemPrompt: vi.fn(() => "parent"),
  } as any;
}

describe("Agent worktree startup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    originalCwd = process.cwd();
    cwd = realpathSync(mkdtempSync(join(tmpdir(), "startup-error-")));
    process.chdir(cwd);
    originalAgentDir = process.env.PI_CODING_AGENT_DIR;
    originalHome = process.env.HOME;
    process.env.PI_CODING_AGENT_DIR = join(cwd, "agent-dir");
    process.env.HOME = cwd;
  });

  afterEach(() => {
    delete (globalThis as any)[Symbol.for("pi-subagents:manager")];
    process.chdir(originalCwd);
    if (originalAgentDir == null) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    if (originalHome == null) delete process.env.HOME;
    else process.env.HOME = originalHome;
    rmSync(cwd, { recursive: true, force: true });
  });

  it.each(["completed", "error", "stopped"])("acknowledges held TUI worktree setup and delivers %s on the same ID", async (status) => {
    const { pi, lifecycle, tools } = makePi();
    const sessionManager = SessionManager.inMemory(cwd);
    pi.appendEntry.mockImplementation((type: string, data: unknown) => sessionManager.appendCustomEntry(type, data));
    pi.sendMessage.mockImplementation((message: Parameters<ExtensionAPI["sendMessage"]>[0]) => {
      sessionManager.appendCustomMessageEntry(message.customType, message.content, message.display, message.details);
    });
    subagentsExtension(pi);
    let idle = false;
    const parentCtx = mockContext({ mode: "tui", hasUI: true, sessionManager, isIdle: () => idle, hasPendingMessages: () => false });
    await lifecycle.get("session_start")({ type: "session_start" }, parentCtx);

    const setup = Promise.withResolvers<WorktreeModule.WorktreeInfo | undefined>();
    vi.mocked(createWorktree).mockImplementationOnce(() => setup.promise);
    let acknowledgement: string | undefined;
    const launch = tools.get("Agent").execute(
      "tc-tui",
      { prompt: "do it", description: "worktree probe", isolation: "worktree", run_in_background: false },
      undefined, undefined, parentCtx,
    ).then((result: unknown) => { acknowledgement = textOf(result); });
    // Handle a regression that rejects while setup is held, and drain it in finally.
    void launch.catch(() => {});
    try {
      await flush();
      expect(createWorktree).toHaveBeenCalled();
      expect(acknowledgement, "Agent should return while worktree creation is held").toEqual(expect.stringMatching(/preparing worktree/i));
      const id = /Agent ID: (\S+)/.exec(acknowledgement!)![1];
      expect(runAgent).not.toHaveBeenCalled();
      expect(pi.events.emit).not.toHaveBeenCalledWith("subagents:failed", expect.anything());

      const path = join(cwd, "worktree");
      const worktree = { path, workPath: path, branch: "pi-agent-probe", baseSha: "abc123" };
      const error = 'Cannot run with isolation: "worktree"';
      if (status === "stopped") {
        await tools.get("stop_subagent").execute("tc-stop", { agent_id: id }, undefined, undefined, parentCtx);
        expect(cleanupWorktree).not.toHaveBeenCalled();
        expect(pi.events.emit).not.toHaveBeenCalledWith("subagents:failed", expect.anything());
        setup.resolve(worktree);
      } else if (status === "completed") {
        vi.mocked(runAgent).mockResolvedValueOnce({
          responseText: "isolated output", aborted: false, steered: false,
          session: { dispose: vi.fn(), messages: [] } as unknown as AgentSession,
        });
        setup.resolve(worktree);
      } else {
        setup.resolve(undefined);
      }
      await flush();
      if (status === "completed") {
        expect(runAgent).toHaveBeenCalledExactlyOnceWith(parentCtx, "do it", expect.objectContaining({ cwd: path }));
      } else {
        expect(runAgent).not.toHaveBeenCalled();
      }
      if (status !== "error") {
        expect(cleanupWorktree).toHaveBeenCalledExactlyOnceWith(pi, cwd, worktree, "worktree probe");
      } else {
        expect(cleanupWorktree).not.toHaveBeenCalled();
      }
      expect(pi.events.emit).toHaveBeenCalledWith(status === "completed" ? "subagents:completed" : "subagents:failed", expect.objectContaining({
        id, status, ...(status === "error" ? { error: expect.stringContaining(error) } : {}),
      }));
      expect(pi.sendMessage).not.toHaveBeenCalled();

      idle = true;
      lifecycle.get("agent_settled")({ type: "agent_settled", aborted: false }, parentCtx);
      await flush();
      expect(pi.sendMessage).toHaveBeenCalledTimes(1);
      const notification = pi.sendMessage.mock.calls[0][0].content;
      expect(notification).toContain(`<task-id>${id}</task-id>`);
      const expected = { completed: "isolated output", error, stopped: "<status>Stopped</status>" };
      expect(notification).toContain(expected[status]);

      // Reading a terminal result consumes its notification, so read after delivery.
      const result = await tools.get("get_subagent_result").execute(
        "tc-result", { agent_id: id }, undefined, undefined, parentCtx,
      );
      expect(textOf(result)).toContain(`Status: ${status}`);
      if (status === "error") expect(textOf(result)).toContain(error);
    } finally {
      setup.resolve(undefined);
      await launch.catch(() => {});
      await lifecycle.get("session_shutdown")({ type: "session_shutdown" }, parentCtx);
    }
  });

  for (const background of [false, true]) {
    it(`rejects instead of returning the diagnostic (run_in_background: ${background})`, async () => {
      const tools = boot();

      await expect(
        tools.get("Agent").execute(
          "tc-1",
          {
            prompt: "do it",
            description: "worktree probe",
            isolation: "worktree",
            run_in_background: background,
          },
          undefined, undefined, ctx(),
        ),
      ).rejects.toThrow('Cannot run with isolation: "worktree"');
    });
  }
});
