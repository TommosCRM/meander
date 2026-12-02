// The two calls of WebAuthn, with the JSON shapes @simplewebauthn/server writes and reads (no browser package).
const toBuf = (s: string) => { const b = atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")); return Uint8Array.from(b, (c) => c.charCodeAt(0)).buffer; };
const toB64 = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
type Desc = { id: string; type?: string; transports?: string[] };
const descs = (l?: Desc[]) => (l ?? []).map((d) => ({ ...d, type: "public-key" as const, id: toBuf(d.id), transports: d.transports as AuthenticatorTransport[] | undefined }));

export async function create(o: any) {
  const c = (await navigator.credentials.create({ publicKey: { ...o, challenge: toBuf(o.challenge), user: { ...o.user, id: toBuf(o.user.id) }, excludeCredentials: descs(o.excludeCredentials) } })) as PublicKeyCredential;
  const r = c.response as AuthenticatorAttestationResponse;
  return { id: c.id, rawId: toB64(c.rawId), type: c.type, clientExtensionResults: c.getClientExtensionResults(), authenticatorAttachment: c.authenticatorAttachment ?? undefined,
    response: { clientDataJSON: toB64(r.clientDataJSON), attestationObject: toB64(r.attestationObject), transports: r.getTransports?.() ?? [] } };
}
export async function get(o: any) {
  const c = (await navigator.credentials.get({ publicKey: { ...o, challenge: toBuf(o.challenge), allowCredentials: descs(o.allowCredentials) } })) as PublicKeyCredential;
  const r = c.response as AuthenticatorAssertionResponse;
  return { id: c.id, rawId: toB64(c.rawId), type: c.type, clientExtensionResults: c.getClientExtensionResults(), authenticatorAttachment: c.authenticatorAttachment ?? undefined,
    response: { clientDataJSON: toB64(r.clientDataJSON), authenticatorData: toB64(r.authenticatorData), signature: toB64(r.signature), userHandle: r.userHandle ? toB64(r.userHandle) : undefined } };
}
