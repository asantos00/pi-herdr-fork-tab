import { execFile } from "node:child_process";
import { unlink } from "node:fs/promises";
import { promisify } from "node:util";
import {
  copyToClipboard,
  SessionManager,
  TreeSelectorComponent,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  findForkChoice,
  findTabName,
  forkTabName,
  parseHerdrLocation,
  tabNewArguments,
  type ForkChoice,
} from "./herdr.ts";

const execFileAsync = promisify(execFile);
const FORK_SHORTCUT = "ctrl+shift+y";

async function run(command: string, args: string[]): Promise<string> {
  const result = await execFileAsync(command, args, {
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
    timeout: 10_000,
  });
  return result.stdout;
}

async function selectForkPoint(pi: ExtensionAPI, ctx: ExtensionContext): Promise<ForkChoice | undefined> {
  const tree = ctx.sessionManager.getTree();
  const entries = ctx.sessionManager.getEntries();
  if (tree.length === 0) return undefined;

  return ctx.ui.custom<ForkChoice | undefined>((tui, _theme, _keybindings, done) => {
    const selector = new TreeSelectorComponent(
      tree,
      ctx.sessionManager.getLeafId(),
      tui.terminal.rows,
      (entryId) => {
        const choice = findForkChoice(entries, entryId);
        if (!choice) {
          ctx.ui.notify("Select a user prompt that has earlier history", "warning");
          return;
        }
        done(choice);
      },
      () => done(undefined),
      (entryId, label) => pi.setLabel(entryId, label),
      undefined,
      "user-only",
    );

    selector.onCopy = async (text) => {
      if (!text) {
        ctx.ui.notify("Selected entry has no text to copy", "error");
        return;
      }
      try {
        await copyToClipboard(text);
        ctx.ui.notify("Copied selected message to clipboard", "info");
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    };

    return selector;
  }, {
    blocked: { kind: "question", message: "Choose where to fork the Pi session" },
  });
}

async function forkIntoTab(pi: ExtensionAPI, ctx: ExtensionContext, requestedName = ""): Promise<void> {
  if (ctx.mode !== "tui") {
    ctx.ui.notify("Forking into a Herdr tab requires interactive mode", "error");
    return;
  }

  const terminalId = process.env.HC_TERMINAL_ID;
  if (!terminalId) {
    ctx.ui.notify("Forking into a tab requires a Herdr-managed terminal", "error");
    return;
  }

  const sessionFile = ctx.sessionManager.getSessionFile();
  if (!sessionFile) {
    ctx.ui.notify("The current session has no persisted conversation to fork", "error");
    return;
  }

  // Snapshot the complete session tree immediately. This remains safe while the
  // current agent is streaming: completed entries and the active user prompt are persisted.
  const selected = await selectForkPoint(pi, ctx);
  if (!selected) return;

  try {
    const terminal = await run("hc", ["get", terminalId, "--json"]);
    const { spaceId, tabId } = parseHerdrLocation(terminal);
    const appState = await run("herdr-app", ["ls"]);
    const name = forkTabName(requestedName, findTabName(appState, tabId), ctx.sessionManager.getSessionName());

    // Work on a separate manager so creating the branched session does not
    // replace the session in this Pi process.
    const source = SessionManager.open(sessionFile, ctx.sessionManager.getSessionDir(), ctx.cwd);
    const forkSessionFile = source.createBranchedSession(selected.forkFromId);
    if (!forkSessionFile) throw new Error("Pi could not persist the forked session");

    try {
      await run("herdr-app", tabNewArguments({
        name,
        spaceId,
        cwd: ctx.cwd,
        sessionFile: forkSessionFile,
        task: selected.draft,
      }));
    } catch (error) {
      await unlink(forkSessionFile).catch(() => undefined);
      throw error;
    }

    ctx.ui.notify(`Opened “${name}”`, "info");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.ui.notify(`Could not fork into a Herdr tab: ${message}`, "error");
  }
}

export default function herdrForkTab(pi: ExtensionAPI): void {
  pi.registerCommand("fork-tab", {
    description: "Choose a history point and fork it into a new Herdr tab",
    handler: async (args, ctx) => forkIntoTab(pi, ctx, args),
  });

  pi.registerShortcut(FORK_SHORTCUT, {
    description: "Choose a history point and fork it into a new Herdr tab",
    handler: async (ctx) => forkIntoTab(pi, ctx),
  });
}
