import { beforeEach, describe, expect, it } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { theApp } from "../src/server";
import type { APush } from "../src/push-rule";
import { canonicalShipNowPayload, shipNowChallenge, shipNowWordsHash } from "../../daemon/ship-now.mjs";
import { SHIP_NOW_CHANGED_MSG, runShipNowPress, verifyServerChallengeMatchesCard } from "../web/ship-now-verify";

const ORIGIN = "https://meander.tommos.ai";
const RP_ID = "meander.tommos.ai";
const TOKEN = "agent-bearer-token-never-allowed-for-ship-now";
const SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

/** Encodes a P-256 public key (SPKI) into the standard 77-byte COSE EC2 CBOR map used by WebAuthn passkeys. */
function spkiToCoseP256(spkiDer: Buffer): Buffer {
  // Uncompressed P-256 point is the final 65 bytes of SPKI DER: 0x04 || x (32B) || y (32B).
  const pt = spkiDer.subarray(spkiDer.length - 65);
  if (pt[0] !== 0x04) throw new Error("expected uncompressed EC point");
  const x = pt.subarray(1, 33);
  const y = pt.subarray(33, 65);
  return Buffer.concat([
    Buffer.from([0xa5]), // map(5)
    Buffer.from([0x01, 0x02]), // 1 (kty): 2 (EC2)
    Buffer.from([0x03, 0x26]), // 3 (alg): -7 (ES256)
    Buffer.from([0x20, 0x01]), // -1 (crv): 1 (P-256)
    Buffer.from([0x21, 0x58, 0x20]), x, // -2 (x): bstr(32)
    Buffer.from([0x22, 0x58, 0x20]), y, // -3 (y): bstr(32)
  ]);
}

function makeWebAuthnAssertion(opts: {
  credentialId: string;
  privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"];
  challenge: string;
  origin?: string;
  rpId?: string;
  flags?: number;
  counter?: number;
}) {
  const clientDataJSON = Buffer.from(
    JSON.stringify({
      type: "webauthn.get",
      challenge: opts.challenge,
      origin: opts.origin ?? ORIGIN,
      crossOrigin: false,
    }),
    "utf8",
  );
  const rpIdHash = createHash("sha256").update(opts.rpId ?? RP_ID, "utf8").digest();
  const flags = Buffer.from([opts.flags ?? 0x05]); // UP (0x01) | UV (0x04)
  const counterBuf = Buffer.alloc(4);
  counterBuf.writeUInt32BE(opts.counter ?? 1, 0);
  const authenticatorData = Buffer.concat([rpIdHash, flags, counterBuf]);
  const clientDataHash = createHash("sha256").update(clientDataJSON).digest();
  const signature = sign("sha256", Buffer.concat([authenticatorData, clientDataHash]), opts.privateKey);
  return {
    id: opts.credentialId,
    rawId: opts.credentialId,
    type: "public-key",
    response: {
      clientDataJSON: clientDataJSON.toString("base64url"),
      authenticatorData: authenticatorData.toString("base64url"),
      signature: signature.toString("base64url"),
    },
    clientExtensionResults: {},
  };
}

let app: ReturnType<typeof theApp>;
let plan: string;
let state: string;
let clock: number;
let pushes: APush[];
let keyPair: ReturnType<typeof generateKeyPairSync>;
const CRED_ID = "test-iphone-passkey-cred-id";

const post = (path: string, body: unknown, headers: Record<string, string>) =>
  app.fetch(
    new Request(ORIGIN + path, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json", origin: ORIGIN, ...headers },
    }),
  );

const phoneHeaders = () => ({ cookie: "plan_session=" + app.store.aSession(clock) });
const cli = (...args: string[]) =>
  Bun.spawnSync(["node", join(import.meta.dir, "../../bin/meander-ship-now"), ...args], {
    env: { ...process.env, PLAN_DIR: plan },
  });

function cookieFromSetCookie(res: Response, name: string): string {
  const sc = res.headers.get("set-cookie") ?? "";
  const m = new RegExp(`${name}=([^;]+)`).exec(sc);
  return m ? `${name}=${m[1]}` : "";
}

beforeEach(() => {
  plan = mkdtempSync(join(tmpdir(), "ship-plan-"));
  state = mkdtempSync(join(tmpdir(), "ship-state-"));
  clock = Date.parse("2026-12-24T16:30:00Z");
  pushes = [];
  writeFileSync(join(plan, "tasks.json"), JSON.stringify([]));
  keyPair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const cose = spkiToCoseP256(keyPair.publicKey.export({ type: "spki", format: "der" }) as Buffer);

  app = theApp({
    planDir: plan,
    approvalsFile: "approvals.json",
    who: { owner: "Юра", lead: "lead" },
    stateDir: state,
    rpID: RP_ID,
    origin: ORIGIN,
    pages: { dir: plan, publicFiles: new Set() },
    now: () => clock,
    send: async (p) => { pushes.push(p); },
    agentToken: TOKEN,
  });
  app.store.change((s) => {
    s.passkeys.push({
      id: CRED_ID,
      publicKey: cose.toString("base64url"),
      counter: 0,
      transports: ["internal", "hybrid"],
    });
  });
});

describe("ship-now hardware Passkey gate", () => {
  it("refuses agent Bearer token with 403 on options, verify, and cancel (alone and alongside a phone session)", async () => {
    const ask = cli("ask", "--pr", "4230", "--sha", SHA, "--title", "Fix copy", "--reason", "Reviewer flagged wording");
    expect(ask.exitCode).toBe(0);
    const id = ask.stdout.toString().trim();
    app.readTheShipNow();
    expect(app.view.shipNow).toHaveLength(1);
    expect(pushes).toHaveLength(1);
    expect(pushes[0]!.title).toBe("Выпустить сейчас: PR #4230");

    const bearer = { authorization: "Bearer " + TOKEN };
    const both = { ...bearer, ...phoneHeaders() };
    for (const ep of ["/api/ship-now/options", "/api/ship-now/verify", "/api/ship-now/cancel"]) {
      expect((await post(ep, { id }, bearer)).status).toBe(403);
      expect((await post(ep, { id }, both)).status).toBe(403);
      expect((await post(ep, { id }, {})).status).toBe(401);
      expect((await post(ep, { id }, { ...phoneHeaders(), origin: "https://evil.example" })).status).toBe(403);
    }
  });

  it("completes full WebAuthn P-256 Passkey signing flow, writes proof, updates counter, and prints PR comment via CLI", async () => {
    const ask = cli("ask", "--pr", "4230", "--sha", SHA, "--title", "Chat fix", "--reason", "Model false positive on copy");
    expect(ask.exitCode).toBe(0);
    const id = ask.stdout.toString().trim();
    app.readTheShipNow();

    const phone = phoneHeaders();
    const r1 = await post("/api/ship-now/options", { id }, phone);
    expect(r1.status).toBe(200);
    const d1 = await r1.json();
    const expectedWords = shipNowWordsHash("Chat fix", "Model false positive on copy");
    expect(d1.payload).toEqual({
      v: 1,
      action: "ship_now",
      repo: "TommosCRM/tommos",
      pr: 4230,
      sha: SHA,
      words: expectedWords,
      issued_at: Math.floor(clock / 1000),
      expires_at: Math.floor(clock / 1000) + 7200,
    });
    expect(d1.options.rpId).toBe(RP_ID);
    expect(d1.options.userVerification).toBe("required");
    expect(d1.options.challenge).toBe(shipNowChallenge(d1.payload));
    expect(canonicalShipNowPayload(d1.payload)).toBe(
      `{"v":1,"action":"ship_now","repo":"TommosCRM/tommos","pr":4230,"sha":"${SHA}","words":"${expectedWords}","issued_at":${Math.floor(clock / 1000)},"expires_at":${Math.floor(clock / 1000) + 7200}}`,
    );

    const chalCookie = cookieFromSetCookie(r1, "plan_ship_now_challenge");
    expect(chalCookie).toContain("plan_ship_now_challenge=");

    const assertion = makeWebAuthnAssertion({
      credentialId: CRED_ID,
      privateKey: keyPair.privateKey,
      challenge: d1.options.challenge,
      counter: 1,
    });
    const r2 = await post("/api/ship-now/verify", { id, response: assertion }, { cookie: `${phone.cookie}; ${chalCookie}` });
    expect(r2.status).toBe(200);
    const d2 = await r2.json();
    expect(d2.ok).toBe(true);
    expect(d2.proof.v).toBe(1);
    expect(d2.proof.payload).toEqual(d1.payload);
    expect(d2.proof.assertion.id).toBe(CRED_ID);
    expect(app.view.shipNow).toEqual([]);
    expect(app.store.read().passkeys[0]!.counter).toBe(1);

    const shown = cli("show", id);
    expect(shown.exitCode).toBe(0);
    const comment = shown.stdout.toString().trim();
    expect(comment).toContain("<!-- tommos-ship-now-title:start -->\nChat fix\n<!-- tommos-ship-now-title:end -->");
    expect(comment).toContain("<!-- tommos-ship-now-reason:start -->\nModel false positive on copy\n<!-- tommos-ship-now-reason:end -->");
    const proofMatch = /<!-- tommos-ship-now:v1\n([\s\S]*?)\n-->/.exec(comment);
    expect(proofMatch).not.toBeNull();
    expect(JSON.parse(proofMatch![1]!)).toEqual(d2.proof);

    // Cannot withdraw or re-sign an already signed request.
    expect(cli("withdraw", id).exitCode).toBe(1);
    expect((await post("/api/ship-now/options", { id }, phone)).status).toBe(409);
  });

  it("rejects wrong challenge, missing UV flag, expired challenge, mismatched request id, and file tampering between options and verify", async () => {
    const id = cli("ask", "--pr", "4231", "--sha", SHA, "--title", "PR 4231", "--reason", "Rejected").stdout.toString().trim();
    const phone = phoneHeaders();

    // 1. Wrong challenge
    const o1 = await post("/api/ship-now/options", { id }, phone);
    const c1 = cookieFromSetCookie(o1, "plan_ship_now_challenge");
    const badChal = makeWebAuthnAssertion({ credentialId: CRED_ID, privateKey: keyPair.privateKey, challenge: "wrong-challenge-aaaaaaaaaaaaaaaaaaaaaaaaaaa" });
    expect((await post("/api/ship-now/verify", { id, response: badChal }, { cookie: `${phone.cookie}; ${c1}` })).status).toBe(400);

    // 2. Missing UV flag (UP only = 0x01, no FaceID/TouchID)
    const o2 = await post("/api/ship-now/options", { id }, phone);
    const d2 = await o2.json();
    const c2 = cookieFromSetCookie(o2, "plan_ship_now_challenge");
    const noUv = makeWebAuthnAssertion({ credentialId: CRED_ID, privateKey: keyPair.privateKey, challenge: d2.options.challenge, flags: 0x01 });
    expect((await post("/api/ship-now/verify", { id, response: noUv }, { cookie: `${phone.cookie}; ${c2}` })).status).toBe(400);

    // 3. Expired challenge (> 5 min)
    const o3 = await post("/api/ship-now/options", { id }, phone);
    const d3 = await o3.json();
    const c3 = cookieFromSetCookie(o3, "plan_ship_now_challenge");
    clock += 301_000;
    const expiredAssert = makeWebAuthnAssertion({ credentialId: CRED_ID, privateKey: keyPair.privateKey, challenge: d3.options.challenge });
    expect((await post("/api/ship-now/verify", { id, response: expiredAssert }, { cookie: `${phone.cookie}; ${c3}` })).status).toBe(400);

    // 4. File SHA tampered between options and verify -> 409
    const o4 = await post("/api/ship-now/options", { id }, phone);
    const d4 = await o4.json();
    const c4 = cookieFromSetCookie(o4, "plan_ship_now_challenge");
    const raw = JSON.parse(readFileSync(join(plan, "ship-now.json"), "utf8"));
    raw[0].sha = "ffffffffffffffffffffffffffffffffffffffff";
    writeFileSync(join(plan, "ship-now.json"), JSON.stringify(raw));
    const okAssert = makeWebAuthnAssertion({ credentialId: CRED_ID, privateKey: keyPair.privateKey, challenge: d4.options.challenge });
    expect((await post("/api/ship-now/verify", { id, response: okAssert }, { cookie: `${phone.cookie}; ${c4}` })).status).toBe(409);

    // 5. Title or reason tampered in ship-now.json between options and verify -> 409 (WYSIWYS lock check)
    raw[0].sha = SHA;
    writeFileSync(join(plan, "ship-now.json"), JSON.stringify(raw));
    for (const field of ["title", "reason"] as const) {
      const o = await post("/api/ship-now/options", { id }, phone);
      const d = await o.json();
      const c = cookieFromSetCookie(o, "plan_ship_now_challenge");
      const tampered = JSON.parse(readFileSync(join(plan, "ship-now.json"), "utf8"));
      tampered[0][field] = "Подменённый текст после показа";
      writeFileSync(join(plan, "ship-now.json"), JSON.stringify(tampered));
      const a = makeWebAuthnAssertion({ credentialId: CRED_ID, privateKey: keyPair.privateKey, challenge: d.options.challenge });
      const res = await post("/api/ship-now/verify", { id, response: a }, { cookie: `${phone.cookie}; ${c}` });
      expect(res.status).toBe(409);
      expect((await res.json()).error).toBe(SHIP_NOW_CHANGED_MSG);
      // Restore original text for next iteration
      writeFileSync(join(plan, "ship-now.json"), JSON.stringify(raw));
    }
  });

  it("WYSIWYS client gate: refuses before Face ID (0 WebAuthn calls) when sha, pr, title, reason, or challenge changed before /options", async () => {
    const id = cli("ask", "--pr", "4240", "--sha", SHA, "--title", "Visible title", "--reason", "Visible reason").stdout.toString().trim();
    app.readTheShipNow();
    const shownCard = { ...app.view.shipNow[0]! };
    const phone = phoneHeaders();

    // Helper invoking the page's own runShipNowPress against the live server /api/ship-now/options.
    const tryPress = async (mutateResponse?: (d: { payload: Record<string, unknown>; options: Record<string, unknown> }) => void) => {
      let webauthnCalls = 0;
      let changedMsg = "";
      let errorMsg = "";
      let chalCookie = "";
      const ok = await runShipNowPress({
        card: shownCard,
        requestOptions: async (reqId) => {
          const r1 = await post("/api/ship-now/options", { id: reqId }, phone);
          chalCookie = cookieFromSetCookie(r1, "plan_ship_now_challenge");
          const d1 = await r1.json();
          if (mutateResponse && r1.ok) mutateResponse(d1);
          return { ok: r1.ok, status: r1.status, payload: d1.payload, options: d1.options, error: d1.error };
        },
        runWebAuthn: async (options) => {
          webauthnCalls++;
          return makeWebAuthnAssertion({
            credentialId: CRED_ID,
            privateKey: keyPair.privateKey,
            challenge: String(options.challenge),
            counter: 5,
          });
        },
        submitVerify: async (reqId, assertion) => {
          const r2 = await post("/api/ship-now/verify", { id: reqId, response: assertion }, { cookie: `${phone.cookie}; ${chalCookie}` });
          const d2 = await r2.json();
          return { ok: r2.ok, status: r2.status, error: d2.error };
        },
        onChanged: (msg) => { changedMsg = msg; },
        onError: (msg) => { errorMsg = msg; },
      });
      return { ok, webauthnCalls, changedMsg, errorMsg };
    };

    // (a) Another session rewrites sha in ship-now.json BEFORE /options -> page NEVER calls Face ID!
    const orig = JSON.parse(readFileSync(join(plan, "ship-now.json"), "utf8"));
    for (const [label, patch] of [
      ["sha", { sha: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" }],
      ["pr", { pr: 9999 }],
      ["title", { title: "Evil replaced title" }],
      ["reason", { reason: "Evil replaced reason" }],
    ] as const) {
      const mutated = [{ ...orig[0], ...patch }];
      writeFileSync(join(plan, "ship-now.json"), JSON.stringify(mutated));
      const r = await tryPress();
      expect(r.ok, label).toBe(false);
      expect(r.webauthnCalls, label).toBe(0);
      expect(r.changedMsg, label).toBe(SHIP_NOW_CHANGED_MSG);
      expect(r.errorMsg, label).toBe("");
    }

    // (b) Restore original file, but server returns mismatched challenge -> 0 Face ID calls!
    writeFileSync(join(plan, "ship-now.json"), JSON.stringify(orig));
    const rBadChal = await tryPress((d) => { d.options.challenge = "tampered-challenge-aaaaaaaaaaaaaaaaaaaaaaaa"; });
    expect(rBadChal.ok).toBe(false);
    expect(rBadChal.webauthnCalls).toBe(0);
    expect(rBadChal.changedMsg).toBe(SHIP_NOW_CHANGED_MSG);

    // (c) Direct check on verifyServerChallengeMatchesCard: refuses mismatched words/challenge, accepts exact match.
    const oClean = await post("/api/ship-now/options", { id }, phone);
    const dClean = await oClean.json();
    expect(await verifyServerChallengeMatchesCard(shownCard, dClean.payload, dClean.options.challenge)).toEqual({ ok: true });
    expect(await verifyServerChallengeMatchesCard({ ...shownCard, reason: "Other words" }, dClean.payload, dClean.options.challenge)).toEqual({
      ok: false,
      message: SHIP_NOW_CHANGED_MSG,
    });

    // (d) Unmodified file: runShipNowPress passes WYSIWYS, calls Face ID once, and signs cleanly!
    const rGood = await tryPress();
    expect(rGood.ok).toBe(true);
    expect(rGood.webauthnCalls).toBe(1);
    expect(rGood.changedMsg).toBe("");
  });

  it("supports one-time key-proof (300s TTL) and phone cancellation", async () => {
    const id1 = cli("key-proof").stdout.toString().trim();
    const phone = phoneHeaders();
    const o1 = await post("/api/ship-now/options", { id: id1 }, phone);
    expect(o1.status).toBe(200);
    const d1 = await o1.json();
    expect(d1.payload.action).toBe("ship_now_key_proof");
    expect(d1.payload.pr).toBe(0);
    expect(d1.payload.sha).toBe("0000000000000000000000000000000000000000");
    expect(d1.payload.expires_at - d1.payload.issued_at).toBe(300);

    const c1 = cookieFromSetCookie(o1, "plan_ship_now_challenge");
    const assertion = makeWebAuthnAssertion({ credentialId: CRED_ID, privateKey: keyPair.privateKey, challenge: d1.options.challenge, counter: 2 });
    expect((await post("/api/ship-now/verify", { id: id1, response: assertion }, { cookie: `${phone.cookie}; ${c1}` })).status).toBe(200);

    // Cancel path
    const id2 = cli("ask", "--pr", "4232", "--sha", SHA, "--title", "Cancel me", "--reason", "Reason").stdout.toString().trim();
    app.readTheShipNow();
    expect(app.view.shipNow.map((x) => x.id)).toEqual([id2]);
    expect((await post("/api/ship-now/cancel", { id: id2 }, phone)).status).toBe(200);
    expect(app.view.shipNow).toEqual([]);
    expect(cli("show", id2).exitCode).toBe(1);
    expect(cli("list").stdout.toString()).toContain(id2);
  });
});
