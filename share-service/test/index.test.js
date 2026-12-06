// Worker tests with Node's built-in runner (no dependency): npm test
// A Map stands in for the R2 bucket, and fetch() is stubbed for Turnstile.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import worker from "../src/index.js";

const HOST = "https://share.test";
const ORIGIN = "https://openplace.live";
const PROOF = "p".repeat(40);
const IDENTITY = "A".repeat(43);
const IMAGE = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function encode(data) {
    return "OPTT1G." + gzipSync(Buffer.from(JSON.stringify(data))).toString("base64url");
}
// The shape the overlay (1.13) sends: v3 with a preview, disabled colours and a position.
const PAYLOAD = encode({ v: 3, n: "Heart", d: IMAGE, r: IMAGE, w: 1, h: 1, o: 0.7, a: false, x: [5, 7], p: [10, 20] });

function fakeBucket() {
    const store = new Map();
    return {
        store,
        async get(key) {
            const o = store.get(key);
            return o ? { body: new Response(o.value).body, size: o.value.length, customMetadata: o.customMetadata, text: async () => o.value } : null;
        },
        async head(key) {
            const o = store.get(key);
            return o ? { size: o.value.length, customMetadata: o.customMetadata } : null;
        },
        async put(key, value, options = {}) {
            store.set(key, { value, customMetadata: options.customMetadata || {} });
        }
    };
}

let env;
let verifyCalls;
const realFetch = globalThis.fetch;
beforeEach(() => {
    env = { SHARES: fakeBucket(), TURNSTILE_SECRET: "secret", TURNSTILE_SITE_KEY: "site-key" };
    verifyCalls = 0;
    globalThis.fetch = async () => {
        verifyCalls++;
        return new Response(JSON.stringify({ success: true, hostname: "share.test" }));
    };
});
afterEach(() => { globalThis.fetch = realFetch; });

function post(body, { origin = ORIGIN, headers = {}, length } = {}) {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    const h = new Headers({ Origin: origin, "Content-Type": "application/json", ...headers });
    if (length !== null) h.set("Content-Length", String(length ?? Buffer.byteLength(text)));
    return new Request(`${HOST}/v1/share`, { method: "POST", headers: h, body: text });
}
const share = (payload = PAYLOAD, identity = IDENTITY, options) => worker.fetch(post({ payload, proof: PROOF, identity }, options), env);

describe("POST /v1/share", () => {
    it("creates a code, then reuses it for the same payload", async () => {
        const first = await share();
        assert.equal(first.status, 201);
        const { code, reused } = await first.json();
        assert.match(code, /^[A-Za-z0-9]{10}$/);
        assert.equal(reused, false);
        assert.match(env.SHARES.store.get(`shares/${code}`).customMetadata.sha256, /^[0-9a-f]{64}$/);
        const again = await (await share()).json();
        assert.deepEqual(again, { code, reused: true });
    });

    it("never hands out a code that holds another payload for the same identity (SS-1)", async () => {
        const attacker = encode({ v: 3, n: "Evil", d: IMAGE, w: 1, h: 1, p: [10, 20] });
        const planted = await (await share(attacker)).json();
        const victim = await (await share()).json();
        assert.equal(victim.reused, false);
        assert.notEqual(victim.code, planted.code);
        assert.equal(env.SHARES.store.get(`shares/index/${IDENTITY}`).value, victim.code);
        assert.deepEqual(await (await share()).json(), { code: victim.code, reused: true });
    });

    it("compares size and text for objects stored before the hash existed (SS-1)", async () => {
        env.SHARES.store.set("shares/OLDOLDOLD1", { value: PAYLOAD, customMetadata: { created: "2026-01-01" } });
        env.SHARES.store.set(`shares/index/${IDENTITY}`, { value: "OLDOLDOLD1", customMetadata: {} });
        assert.deepEqual(await (await share()).json(), { code: "OLDOLDOLD1", reused: true });
        env.SHARES.store.set("shares/OLDOLDOLD1", { value: PAYLOAD.slice(0, -2) + "xx", customMetadata: {} });
        const other = await (await share()).json();
        assert.equal(other.reused, false);
        assert.notEqual(other.code, "OLDOLDOLD1");
    });

    it("gives the same code back for the same template under another name, preview or compression", async () => {
        const first = await (await share()).json();
        const renamed = encode({ v: 3, n: "Heart again", d: IMAGE, r: IMAGE + "AA", w: 1, h: 1, o: 0.7, a: false, x: [7, 5], p: [10, 20] });
        assert.notEqual(renamed, PAYLOAD);
        assert.deepEqual(await (await share(renamed)).json(), { code: first.code, reused: true });
        const plain = "OPTT1J." + Buffer.from(JSON.stringify({ v: 3, n: "Heart", d: IMAGE, w: 1, h: 1, o: 0.7, a: false, x: [5, 7], p: [10, 20] })).toString("base64url");
        assert.deepEqual(await (await share(plain)).json(), { code: first.code, reused: true });
    });

    it("gives the same code back when the client sends another identity for the same template", async () => {
        const first = await (await share()).json();
        assert.deepEqual(await (await share(PAYLOAD, "B".repeat(43))).json(), { code: first.code, reused: true });
    });

    it("reuses a code stored before the template hash existed, when it holds the same template", async () => {
        env.SHARES.store.set("shares/OLDOLDOLD1", { value: PAYLOAD, customMetadata: { created: "2026-01-01", sha256: "0".repeat(64) } });
        env.SHARES.store.set(`shares/index/${IDENTITY}`, { value: "OLDOLDOLD1", customMetadata: {} });
        const renamed = encode({ v: 3, n: "Other name", d: IMAGE, w: 1, h: 1, o: 0.7, a: false, x: [5, 7], p: [10, 20] });
        assert.deepEqual(await (await share(renamed)).json(), { code: "OLDOLDOLD1", reused: true });
    });

    it("makes a new code when the place, the size, the look or the image differs", async () => {
        const first = await (await share()).json();
        const base = { v: 3, n: "Heart", d: IMAGE, r: IMAGE, w: 1, h: 1, o: 0.7, a: false, x: [5, 7], p: [10, 20] };
        for (const change of [{ p: [11, 20] }, { w: 2 }, { o: 0.5 }, { x: [5] }, { d: IMAGE.replace("AAAAB", "AAAAC") }]) {
            const other = await (await share(encode({ ...base, ...change }))).json();
            assert.equal(other.reused, false, JSON.stringify(change));
            assert.notEqual(other.code, first.code);
        }
    });

    it("takes the site server's key instead of a human check, an origin and the limit", async () => {
        env.ADMIN_SHARE_KEY = "k".repeat(40);
        env.SHARE_WRITE_LIMITER = { limit: async () => ({ success: false }) };
        const keyed = (key, body = { payload: PAYLOAD, identity: IDENTITY }) => {
            const text = JSON.stringify(body);
            return worker.fetch(new Request(`${HOST}/v1/share`, { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(text)), "X-Share-Key": key }, body: text }), env);
        };
        const made = await keyed("k".repeat(40));
        assert.equal(made.status, 201);
        assert.match((await made.json()).code, /^[A-Za-z0-9]{10}$/);
        assert.equal(verifyCalls, 0);
        // The payload rules still hold for a keyed request.
        assert.equal((await keyed("k".repeat(40), { payload: encode({ v: 9, d: IMAGE }), identity: IDENTITY })).status, 400);
        // A wrong key is refused even from an allowed origin with a good proof.
        const wrong = await share(PAYLOAD, IDENTITY, { headers: { "X-Share-Key": "x".repeat(40) } });
        assert.equal(wrong.status, 403);
        assert.deepEqual(await wrong.json(), { error: "Share key is not valid." });
        // No key set, or one too short to be a secret: the door stays shut.
        env.ADMIN_SHARE_KEY = "short";
        assert.equal((await keyed("short")).status, 403);
        delete env.ADMIN_SHARE_KEY;
        assert.equal((await keyed("")).status, 403);
        // Without a key header nothing changed: the limit applies.
        assert.equal((await share()).status, 429);
    });

    it("answers 411 and 413 before reading the body (SS-2)", async () => {
        assert.equal((await worker.fetch(post({ payload: PAYLOAD, proof: PROOF, identity: IDENTITY }, { length: null }), env)).status, 411);
        const tooBig = await worker.fetch(post({ payload: PAYLOAD, proof: PROOF, identity: IDENTITY }, { length: 60_000_000 }), env);
        assert.equal(tooBig.status, 413);
        assert.equal(verifyCalls, 0);
    });

    it("checks a proof sent in X-Share-Proof before the body", async () => {
        globalThis.fetch = async () => { verifyCalls++; return new Response(JSON.stringify({ success: false })); };
        const res = await worker.fetch(post("not even json", { headers: { "X-Share-Proof": PROOF } }), env);
        assert.equal(res.status, 403);
        assert.equal(verifyCalls, 1);
    });

    it("refuses payloads that are not template shares (SS-4)", async () => {
        const bad = [
            encode({ v: 3, n: "x", d: "javascript:alert(1)" }),
            encode({ v: 9, d: IMAGE }),
            encode({ v: 3, d: IMAGE, w: -5, h: 1 }),
            encode({ v: 3, d: IMAGE, p: [null, 3] }),
            encode({ v: 3, d: IMAGE, x: ["5"] }),
            encode({ v: 3, d: IMAGE, n: "n".repeat(2000) }),
            "OPTT1G." + Buffer.from("not gzip").toString("base64url"),
            "OPTT1G." + gzipSync(Buffer.alloc(65 * 1024 * 1024, 32), { level: 1 }).toString("base64url")
        ];
        for (const payload of bad) {
            const res = await share(payload);
            assert.equal(res.status, 400, payload.slice(0, 40));
            assert.match((await res.json()).error, /invalid/);
        }
        assert.equal(env.SHARES.store.size, 0);
    });

    it("keeps CORS headers on errors and answers 503 when Turnstile cannot be reached (SS-7)", async () => {
        globalThis.fetch = async () => { throw new TypeError("network down"); };
        const down = await share();
        assert.equal(down.status, 503);
        assert.equal(down.headers.get("Access-Control-Allow-Origin"), ORIGIN);
        globalThis.fetch = async () => new Response(JSON.stringify({ success: true, hostname: "share.test" }));
        env.SHARES.put = async () => { throw new Error("R2 down"); };
        const broken = await share();
        assert.equal(broken.status, 500);
        assert.equal(broken.headers.get("Access-Control-Allow-Origin"), ORIGIN);
        assert.equal(broken.headers.get("X-Content-Type-Options"), "nosniff");
    });

    it("answers 429 when the rate limiter says so (SS-3)", async () => {
        env.SHARE_WRITE_LIMITER = { limit: async ({ key }) => ({ success: key !== "203.0.113.9" }) };
        const limited = await share(PAYLOAD, IDENTITY, { headers: { "CF-Connecting-IP": "203.0.113.9" } });
        assert.equal(limited.status, 429);
        assert.equal(limited.headers.get("Retry-After"), "60");
        assert.equal((await share(PAYLOAD, IDENTITY, { headers: { "CF-Connecting-IP": "198.51.100.1" } })).status, 201);
    });
});

describe("origins and headers (SS-8)", () => {
    it("refuses localhost origins unless ALLOW_LOCAL_ORIGINS is 1", async () => {
        assert.equal((await share(PAYLOAD, IDENTITY, { origin: "http://localhost:3000" })).status, 403);
        env.ALLOW_LOCAL_ORIGINS = "1";
        assert.equal((await share(PAYLOAD, IDENTITY, { origin: "http://localhost:3000" })).status, 201);
    });

    it("lets vibeplace.art share and embed the challenge, but not other sites", async () => {
        const res = await share(PAYLOAD, IDENTITY, { origin: "https://vibeplace.art" });
        assert.equal(res.status, 201);
        assert.equal(res.headers.get("Access-Control-Allow-Origin"), "https://vibeplace.art");
        assert.equal((await share(PAYLOAD, IDENTITY, { origin: "https://evil.example" })).status, 403);
        const page = await worker.fetch(new Request(`${HOST}/v1/challenge`), env);
        assert.match(page.headers.get("Content-Security-Policy"), /frame-ancestors [^;]*https:\/\/vibeplace\.art/);
    });

    it("sends nosniff, a preflight max-age and the proof header in the preflight", async () => {
        const res = await worker.fetch(new Request(`${HOST}/v1/share`, { method: "OPTIONS", headers: { Origin: ORIGIN } }), env);
        assert.equal(res.status, 204);
        assert.equal(res.headers.get("Access-Control-Max-Age"), "86400");
        assert.match(res.headers.get("Access-Control-Allow-Headers"), /X-Share-Proof/);
        assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
    });

    it("limits the challenge page's frame ancestors to production unless local origins are allowed", async () => {
        const page = await worker.fetch(new Request(`${HOST}/v1/challenge`), env);
        assert.doesNotMatch(page.headers.get("Content-Security-Policy"), /localhost/);
        env.ALLOW_LOCAL_ORIGINS = "1";
        const dev = await worker.fetch(new Request(`${HOST}/v1/challenge`), env);
        assert.match(dev.headers.get("Content-Security-Policy"), /localhost/);
    });
});

describe("GET /v1/share/{code}", () => {
    it("returns the stored payload with CORS and nosniff, 404 for an unknown code", async () => {
        const { code } = await (await share()).json();
        const res = await worker.fetch(new Request(`${HOST}/v1/share/${code}`, { headers: { Origin: ORIGIN } }), env);
        assert.equal(res.status, 200);
        assert.equal(await res.text(), PAYLOAD);
        assert.equal(res.headers.get("Access-Control-Allow-Origin"), ORIGIN);
        assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
        const missing = await worker.fetch(new Request(`${HOST}/v1/share/ABCDEFGHIJ`, { headers: { Origin: ORIGIN } }), env);
        assert.equal(missing.status, 404);
    });

    it("answers 429 when the read limiter says so", async () => {
        env.SHARE_READ_LIMITER = { limit: async () => ({ success: false }) };
        const res = await worker.fetch(new Request(`${HOST}/v1/share/ABCDEFGHIJ`, { headers: { Origin: ORIGIN } }), env);
        assert.equal(res.status, 429);
    });
});
