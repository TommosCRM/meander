import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type P = { pid: number; parent: number; argv: string[]; group?: string; cwd?: string };
let n = 0;
/** An invented box: folders in the shape of /proc, under home. */
export function procOf(home: string, ps: P[]): string {
  const root = join(home, `proc-${n++}`);
  for (const p of ps) {
    const d = join(root, String(p.pid));
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "cmdline"), p.argv.join("\0") + "\0");
    writeFileSync(join(d, "status"), `Name:\tx\nPPid:\t${p.parent}\nUid:\t1000\t1000\t1000\t1000\n`);
    writeFileSync(join(d, "cgroup"), `0::${p.group ?? "/tmux.scope"}\n`);
    symlinkSync(p.cwd ?? "/w/wt-a", join(d, "cwd"));
  }
  return root;
}
