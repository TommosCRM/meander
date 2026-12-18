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
  oracleSshKey?: string;
  oracleRemote?: string;
};

export function theConfig(): Config {
  const file = process.env.MEANDER_CONFIG ?? join(homedir(), ".config/meander/config.json");
  const c = JSON.parse(readFileSync(file, "utf8")) as Partial<Config>;
  for (const k of ["planDir", "approvalsFile", "owner", "leadSession", "repo", "origin", "rpId"] as const) {
    if (!c[k]) throw new Error(file + ": no " + k);
  }
  return c as Config;
}
