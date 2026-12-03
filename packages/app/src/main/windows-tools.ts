import { existsSync } from "node:fs";
import { win32 } from "node:path";

const tools = {
  gh: { executable: "gh.exe", installation: ["GitHub CLI"] },
  git: { executable: "git.exe", installation: ["Git", "cmd"] },
};

export function windowsToolPaths(tool: keyof typeof tools, env = process.env): string[] {
  const { executable, installation } = tools[tool];
  // Resolve absolute paths ourselves so starting Gander from a checkout doesn't run
  // a same-named executable in that checkout. Prefer the user's PATH installations.
  const onPath = (env.PATH ?? "").split(win32.delimiter)
    .map((dir) => dir.replace(/^"(.*)"$/, "$1"))
    .filter((dir) => win32.isAbsolute(dir) && win32.parse(dir).root.length > 1)
    .map((dir) => win32.join(dir, executable));
  const standard = win32.join(env.ProgramFiles ?? "C:\\Program Files", ...installation, executable);
  return [...new Set([...onPath, standard])].filter(existsSync);
}
