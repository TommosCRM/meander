/** The settings of this box, from ~/.config/meander/config.json (or MEANDER_CONFIG): see meander.config.example.json. */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Config = {
  planDir: string;
  approvalsFile: string;
  owner: string;
  leadSession: string;
  repo: string;
  origin: string;
  rpId: string;
  courier: string;
  repoDir?: string;
  stateDir?: string;
  mailDir?: string;
  /** The store of the owner's own words: his answers from the phone are kept there too. No path, no line. */
  wordsDir?: string;
  oracleSshKey?: string;
  oracleRemote?: string;
};

/** The store of his words. A copy of the app on another plan (PLAN_DIR, a look or a trial) has none: its answers are not his. */
export const theWordsDir = (c: Pick<Config, "wordsDir">, env: Record<string, string | undefined>) => (env.PLAN_DIR ? undefined : c.wordsDir);

export function theConfig(): Config {
  const file = process.env.MEANDER_CONFIG ?? join(homedir(), ".config/meander/config.json");
  const c = JSON.parse(readFileSync(file, "utf8")) as Partial<Config>;
  for (const k of ["planDir", "approvalsFile", "owner", "leadSession", "repo", "origin", "rpId"] as const) {
    if (!c[k]) throw new Error(file + ": no " + k);
  }
  return c as Config;
}
