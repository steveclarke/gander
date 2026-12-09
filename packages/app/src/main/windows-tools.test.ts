import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { windowsToolPaths } from "./windows-tools.js";

describe.skipIf(process.platform !== "win32")("Windows Git tools", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "gander-tools-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it.each([
    { tool: "gh", install: ["GitHub CLI"] },
    { tool: "git", install: ["Git", "cmd"] },
  ] as const)("looks for $tool on PATH before its Program Files location", ({ tool, install }) => {
    const bin = join(dir, "User Tools");
    const programFiles = join(dir, "Program Files");
    const installDir = join(programFiles, ...install);
    mkdirSync(bin);
    mkdirSync(installDir, { recursive: true });
    const preferred = join(bin, tool + ".exe");
    const fallback = join(installDir, tool + ".exe");
    writeFileSync(preferred, "");
    writeFileSync(fallback, "");

    expect(windowsToolPaths(tool, { PATH: ';"' + bin + '";.', ProgramFiles: programFiles }))
      .toEqual([preferred, fallback]);
    expect(windowsToolPaths(tool, { PATH: "", ProgramFiles: programFiles })).toEqual([fallback]);
  });
});
