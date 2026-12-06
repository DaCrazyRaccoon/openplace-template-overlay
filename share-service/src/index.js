// Origins that may call the API and embed the verification challenge.
// Local development origins (http://localhost / 127.0.0.1, any port) are
// allowed only when the deployment sets ALLOW_LOCAL_ORIGINS = "1" (audit SS-8).
const PRIMARY_ORIGIN = "https://openplace.live";
// vibeplace.art is the public alpha copy of openplace (same overlay, same codes).
const PRODUCTION_ORIGINS = new Set([PRIMARY_ORIGIN, "https://www.openplace.live", "https://vibeplace.art", "https://www.vibeplace.art"]);
const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

function originPolicy(env) {
    const allowLocal = env?.ALLOW_LOCAL_ORIGINS === "1";
    return {
        allows: (origin) => typeof origin === "string" && (PRODUCTION_ORIGINS.has(origin) || (allowLocal && LOCAL_ORIGIN.test(origin))),
        frameAncestors: `https://openplace.live https://www.openplace.live https://vibeplace.art https://www.vibeplace.art${allowLocal ? " http://localhost:* http://127.0.0.1:*" : ""}`
    };
}

const CODE_LENGTH = 10;
const MAX_PAYLOAD_CHARS = 48_000_000;
const MAX_BODY_BYTES = MAX_PAYLOAD_CHARS + 8192;
// Decompressed share JSON above this size is refused (the overlay uses the same cap).
const MAX_JSON_BYTES = 64 * 1024 * 1024;
const CODE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const SHORT_CODE = new RegExp(`^[A-Za-z0-9]{${CODE_LENGTH}}$`);
const PAYLOAD_CODE = /^OPTT1([GJ])\.([A-Za-z0-9_-]+)$/;
const SHARE_IDENTITY = /^[A-Za-z0-9_-]{43}$/;
const SITEVERIFY_TIMEOUT_MS = 5000;

// Every response: no MIME sniffing (audit SS-8).
const BASE_HEADERS = { "X-Content-Type-Options": "nosniff" };

function cors(request, policy) {
    const origin = request.headers.get("Origin");
    return policy.allows(origin) ? {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, X-Share-Proof",
        "Access-Control-Max-Age": "86400",
        "Vary": "Origin"
    } : {};
}

// The page embedding the challenge iframe — postMessage target for the proof.
function embedderOrigin(request, policy) {
    try {
        const origin = new URL(request.headers.get("Referer") || "").origin;
        if (policy.allows(origin)) return origin;
    } catch (_) { /* no or malformed referrer */ }
    return PRIMARY_ORIGIN;
}

function json(request, policy, body, status = 200, extra = {}) {
    return new Response(JSON.stringify(body), { status, headers: { ...BASE_HEADERS, ...cors(request, policy), "Content-Type": "application/json; charset=UTF-8", "Cache-Control": "no-store", ...extra } });
}

function shareKey(code) {
    return `shares/${code}`;
}

function shareIndexKey(identity) {
    return `shares/index/${identity}`;
}

/** The service's own index: one code for each template, whatever identity the client sent. */
function shareTemplateKey(template) {
    return `shares/template/${template}`;
}

function randomCode() {
    let code = "";
    while (code.length < CODE_LENGTH) {
        const bytes = crypto.getRandomValues(new Uint8Array(16));
        for (const byte of bytes) {
            if (byte >= 248) continue;
            code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
            if (code.length === CODE_LENGTH) return code;
        }
    }
    return code;
}

async function sha256Hex(text) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

class ServiceUnavailable extends Error {}

const MIN_SHARE_KEY_CHARS = 32;

/**
 * The site's own server may create shares with a key instead of a human
 * check (ADMIN_SHARE_KEY, a secret of at least 32 characters; unset = no
 * such door). "none": no key sent. "bad": a key that does not match.
 * Both sides are hashed first, so the comparison takes the same time
 * whatever the key.
 */
async function shareKeyState(request, env) {
    const sent = request.headers.get("X-Share-Key");
    if (sent === null) return "none";
    const expected = typeof env.ADMIN_SHARE_KEY === "string" ? env.ADMIN_SHARE_KEY : "";
    if (expected.length < MIN_SHARE_KEY_CHARS) return "bad";
    const [a, b] = await Promise.all([sha256Hex(sent), sha256Hex(expected)]);
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0 ? "good" : "bad";
}

/** Server-side Turnstile check. Network trouble or a slow answer is a 503, not a 500 (audit SS-7). */
async function verifyTurnstile(request, secret, token) {
    if (typeof token !== "string" || token.length < 20 || token.length > 4096) return false;
    const form = new FormData();
    form.set("secret", secret);
    form.set("response", token);
    const remoteIp = request.headers.get("CF-Connecting-IP");
    if (remoteIp) form.set("remoteip", remoteIp);
    let response;
    try {
        response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form, signal: AbortSignal.timeout(SITEVERIFY_TIMEOUT_MS) });
    } catch (_) {
        throw new ServiceUnavailable("Share verification is unavailable. Please try again later.");
    }
    if (!response.ok) throw new ServiceUnavailable("Share verification is unavailable. Please try again later.");
    const result = await response.json();
    return result?.success === true && result.hostname === new URL(request.url).hostname;
}

/** Workers Rate Limiting binding, keyed by client IP; a missing binding means no limit (audit SS-3). */
async function overLimit(limiter, request) {
    if (!limiter || typeof limiter.limit !== "function") return false;
    try {
        const { success } = await limiter.limit({ key: request.headers.get("CF-Connecting-IP") || "unknown" });
        return success === false;
    } catch (_) {
        return false;
    }
}

function base64UrlToBytes(text) {
    const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - text.length % 4) % 4));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

async function gunzipBounded(bytes, limit) {
    const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
    const chunks = [];
    let total = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.length;
            if (total > limit) throw new Error("too large once decompressed");
            chunks.push(value);
        }
    } finally {
        reader.cancel().catch(() => {});
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) { out.set(chunk, at); at += chunk.length; }
    return out;
}

const finite = (v) => typeof v === "number" && Number.isFinite(v);
const absentOr = (v, check) => v === undefined || v === null || check(v);

/** The JSON inside a share payload; throws when it cannot be read. */
async function decodePayload(payload) {
    const match = PAYLOAD_CODE.exec(payload);
    if (!match) throw new Error("not a share code");
    let bytes = base64UrlToBytes(match[2]);
    if (match[1] === "G") bytes = await gunzipBounded(bytes, MAX_JSON_BYTES);
    else if (bytes.length > MAX_JSON_BYTES) throw new Error("too large");
    return JSON.parse(new TextDecoder().decode(bytes));
}

/**
 * What makes two shares the same template: the image, its size, its look and
 * its place. The name, the preview and the way the text was compressed are
 * left out, so the same template gets its code back from any browser.
 */
async function templateHash(data) {
    // The defaults are the ones the template tool applies when it reads a share.
    const x = Array.isArray(data.x) ? [...new Set(data.x)].sort((a, b) => a - b) : [];
    const o = typeof data.o === "number" ? Math.min(1, Math.max(0, data.o)) : 0.7;
    const same = { d: data.d, w: data.w ?? null, h: data.h ?? null, o, a: data.a !== false, x, p: data.p ?? null };
    return sha256Hex(JSON.stringify(same));
}

/** Why a share payload is not acceptable (audit SS-4), or its decoded data when it is. */
async function payloadProblem(payload) {
    if (!PAYLOAD_CODE.test(payload)) return "not a share code";
    let data;
    try {
        data = await decodePayload(payload);
    } catch (_) {
        return "not readable";
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) return "not an object";
    if (![1, 2, 3].includes(data.v)) return "unknown version";
    if (typeof data.d !== "string" || !/^data:image\/[a-z0-9.+-]{1,40};base64,/i.test(data.d)) return "no template image";
    if (!absentOr(data.r, (r) => typeof r === "string" && /^data:image\/png;base64,/i.test(r))) return "bad preview";
    if (!absentOr(data.n, (n) => typeof n === "string" && n.length <= 1000)) return "bad name";
    if (!absentOr(data.w, (w) => finite(w) && w > 0 && w <= 65535) || !absentOr(data.h, (h) => finite(h) && h > 0 && h <= 65535)) return "bad size";
    if (!absentOr(data.o, finite)) return "bad opacity";
    if (!absentOr(data.a, (a) => typeof a === "boolean")) return "bad ratio flag";
    if (!absentOr(data.x, (x) => Array.isArray(x) && x.length <= 256 && x.every((i) => Number.isInteger(i) && i >= 0 && i <= 255))) return "bad colours";
    if (!absentOr(data.p, (p) => Array.isArray(p) && p.length === 2 && p.every(finite))) return "bad position";
    return data;
}

/**
 * The stored object holds exactly this payload (audit SS-1: the identity is
 * computed by the client, so an index hit alone proves nothing). Objects
 * written before this check carry no hash: their size and text are compared.
 */
async function storedPayloadMatches(env, code, head, payload, hash, template) {
    if (head.customMetadata?.sha256 === hash) return true;
    // Not the same text. It is still the same template when the stored object
    // holds the same image, size, look and place (a new name, another browser's
    // preview or compression). The template hash is the service's own.
    const storedTemplate = head.customMetadata?.template;
    if (storedTemplate) return storedTemplate === template;
    const object = await env.SHARES.get(shareKey(code));
    if (!object) return false;
    const text = await object.text();
    if (text === payload) return true;
    try {
        return await templateHash(await decodePayload(text)) === template;
    } catch (_) {
        return false;
    }
}

function challengePage(siteKey, embedder) {
    const target = JSON.stringify(embedder);
    return `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#10161c;color:#eef3f8;font:13px system-ui,sans-serif}main{display:grid;gap:10px;justify-items:center;padding:18px;text-align:center}</style><main><span>Verifying share request…</span><div class="cf-turnstile" data-sitekey="${siteKey}" data-callback="complete" data-error-callback="failed" data-expired-callback="failed"></div></main><script>const target=${target};function complete(token){parent.postMessage({type:"openplace-template-share-proof",token},target)}function failed(){parent.postMessage({type:"openplace-template-share-error",message:"Verification failed. Please try again."},target)}</script><script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>`;
}

async function createShare(request, env, policy) {
    // A keyed request comes from the site's server: no browser origin, no
    // per-address limit and no human check. A wrong key is refused outright.
    const key = await shareKeyState(request, env);
    if (key === "bad") return json(request, policy, { error: "Share key is not valid." }, 403);
    const keyed = key === "good";
    if (!keyed && !policy.allows(request.headers.get("Origin"))) return json(request, policy, { error: "Origin not allowed." }, 403);
    if (!keyed && await overLimit(env.SHARE_WRITE_LIMITER, request)) return json(request, policy, { error: "Too many share requests. Please wait a minute." }, 429, { "Retry-After": "60" });
    // Size first, before any byte of the body is read (audit SS-2).
    const lengthHeader = request.headers.get("Content-Length");
    if (lengthHeader === null) return json(request, policy, { error: "Content-Length is required." }, 411);
    const length = Number(lengthHeader);
    if (!Number.isSafeInteger(length) || length < 0) return json(request, policy, { error: "Content-Length is invalid." }, 400);
    if (length > MAX_BODY_BYTES) return json(request, policy, { error: "Share payload is too large." }, 413);
    if (!keyed && !env.TURNSTILE_SECRET) return json(request, policy, { error: "Sharing verification is not configured." }, 503);
    // A proof in the X-Share-Proof header is checked before the body is read;
    // clients that send it in the body still work.
    const headerProof = keyed ? null : request.headers.get("X-Share-Proof");
    if (headerProof !== null && !await verifyTurnstile(request, env.TURNSTILE_SECRET, headerProof)) return json(request, policy, { error: "Share verification failed." }, 403);
    const text = await request.text();
    if (text.length > MAX_BODY_BYTES) return json(request, policy, { error: "Share payload is too large." }, 413);
    let body;
    try { body = JSON.parse(text); } catch (_) { return json(request, policy, { error: "Request body must be valid JSON." }, 400); }
    const payload = body?.payload;
    const identity = body?.identity;
    if (typeof payload !== "string" || payload.length > MAX_PAYLOAD_CHARS || !PAYLOAD_CODE.test(payload)) return json(request, policy, { error: "Share payload is invalid." }, 400);
    if (typeof identity !== "string" || !SHARE_IDENTITY.test(identity)) return json(request, policy, { error: "Share identity is invalid." }, 400);
    if (!keyed && headerProof === null && !await verifyTurnstile(request, env.TURNSTILE_SECRET, body?.proof)) return json(request, policy, { error: "Share verification failed." }, 403);
    const data = await payloadProblem(payload);
    if (typeof data === "string") return json(request, policy, { error: `Share payload is invalid (${data}).` }, 400);
    const hash = await sha256Hex(payload);
    const template = await templateHash(data);
    const indexMeta = { httpMetadata: { contentType: "text/plain; charset=UTF-8", cacheControl: "no-store" } };
    // The client's identity first (codes made before the template index), then the service's own index.
    for (const key of [shareIndexKey(identity), shareTemplateKey(template)]) {
        const indexed = await env.SHARES.get(key);
        if (!indexed) continue;
        const code = (await indexed.text()).trim();
        const head = SHORT_CODE.test(code) ? await env.SHARES.head(shareKey(code)) : null;
        if (head && await storedPayloadMatches(env, code, head, payload, hash, template)) {
            if (key !== shareTemplateKey(template) && !await env.SHARES.head(shareTemplateKey(template))) {
                await env.SHARES.put(shareTemplateKey(template), code, { ...indexMeta, customMetadata: { created: new Date().toISOString() } });
            }
            return json(request, policy, { code, reused: true });
        }
    }
    for (let attempt = 0; attempt < 8; attempt++) {
        const code = randomCode();
        if (await env.SHARES.head(shareKey(code))) continue;
        const created = new Date().toISOString();
        await env.SHARES.put(shareKey(code), payload, { httpMetadata: { contentType: "text/plain; charset=UTF-8", cacheControl: "no-store" }, customMetadata: { created, sha256: hash, template } });
        await env.SHARES.put(shareIndexKey(identity), code, { ...indexMeta, customMetadata: { created } });
        await env.SHARES.put(shareTemplateKey(template), code, { ...indexMeta, customMetadata: { created } });
        return json(request, policy, { code, reused: false }, 201);
    }
    return json(request, policy, { error: "Could not allocate a share code. Please try again." }, 503);
}

async function route(request, env, policy) {
    const url = new URL(request.url);
    const originAllowed = policy.allows(request.headers.get("Origin"));
    if (request.method === "OPTIONS") return originAllowed ? new Response(null, { status: 204, headers: { ...BASE_HEADERS, ...cors(request, policy) } }) : json(request, policy, { error: "Origin not allowed." }, 403);
    if (request.method === "GET" && url.pathname === "/") return json(request, policy, { service: "openplace template sharing" });
    if (request.method === "GET" && url.pathname === "/v1/challenge") {
        const siteKey = String(env.TURNSTILE_SITE_KEY || "");
        if (!/^[A-Za-z0-9_-]+$/.test(siteKey) || !env.TURNSTILE_SECRET) return json(request, policy, { error: "Sharing verification is not configured." }, 503);
        return new Response(challengePage(siteKey, embedderOrigin(request, policy)), { headers: { ...BASE_HEADERS, "Content-Type": "text/html; charset=UTF-8", "Cache-Control": "no-store", "Content-Security-Policy": `default-src 'self'; script-src 'self' https://challenges.cloudflare.com 'unsafe-inline'; frame-src https://challenges.cloudflare.com; connect-src https://challenges.cloudflare.com; img-src https://challenges.cloudflare.com data:; style-src 'unsafe-inline'; frame-ancestors ${policy.frameAncestors}` } });
    }
    if (request.method === "POST" && url.pathname === "/v1/share") return createShare(request, env, policy);
    const match = url.pathname.match(/^\/v1\/share\/([A-Za-z0-9]{10})$/);
    if (request.method === "GET" && match) {
        if (!originAllowed) return json(request, policy, { error: "Origin not allowed." }, 403);
        if (await overLimit(env.SHARE_READ_LIMITER, request)) return json(request, policy, { error: "Too many requests. Please wait a minute." }, 429, { "Retry-After": "60" });
        const object = await env.SHARES.get(shareKey(match[1]));
        if (!object) return json(request, policy, { error: "Share code not found." }, 404);
        return new Response(object.body, { headers: { ...BASE_HEADERS, ...cors(request, policy), "Content-Type": "text/plain; charset=UTF-8", "Cache-Control": "no-store" } });
    }
    return json(request, policy, { error: "Not found." }, 404);
}

export default {
    async fetch(request, env) {
        const policy = originPolicy(env);
        try {
            return await route(request, env, policy);
        } catch (error) {
            // Errors keep their CORS headers, so the overlay can show the message (audit SS-7).
            if (error instanceof ServiceUnavailable) return json(request, policy, { error: error.message }, 503);
            console.error("share service error", error);
            return json(request, policy, { error: "The sharing service had an internal error. Please try again later." }, 500);
        }
    }
};
