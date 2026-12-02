#!/usr/bin/env bun
/**
 * The first sign-in (or a new phone): a one-time link of registration, 15 minutes, one use, sent to the owner by the
 * courier of the config (a command that sends the text it reads on stdin). The link's secret is never printed here; we keep
 * only its hash.
 *   bun bin/first-sign-in.ts
 */
import { join } from "node:path";
import { Store } from "../src/store";
import { theConfig } from "../src/config";

const C = theConfig();
const ORIGIN = process.env.ORIGIN ?? C.origin;
const store = new Store(process.env.STATE_DIR ?? join(import.meta.dir, "..", "secrets"));
const link = ORIGIN + "/join?t=" + store.aJoinLink(Date.now());
const p = Bun.spawn([C.courier, "--text", "-"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
p.stdin.write("Meander (План Tommos): вход на телефоне. Ссылка действует 15 минут и один раз. Откройте её в Safari, нажмите «Создать ключ входа» и подтвердите Face ID.\n" + link + "\n");
p.stdin.end();
const code = await p.exited;
const said = (await new Response(p.stdout).text()).trim().split("\n").filter((l) => l.startsWith("sent")).length;
if (code !== 0 || !said) { console.error("The link was NOT sent: the courier's exit " + code + ". " + (await new Response(p.stderr).text()).slice(0, 200)); process.exit(1); }
console.log("Sent by the courier: a one-time link of sign-in, 15 minutes, one use.");
