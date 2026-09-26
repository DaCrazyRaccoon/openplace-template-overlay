// Origins that may call the API and embed the verification challenge.
// localhost/127.0.0.1 (any port) are allowed for development previews.
const PRIMARY_ORIGIN = "https://openplace.live";
const ALLOWED_ORIGINS = new Set([PRIMARY_ORIGIN, "https://www.openplace.live"]);
const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const FRAME_ANCESTORS = "https://openplace.live https://www.openplace.live http://localhost:* http://127.0.0.1:*";

function isAllowedOrigin(origin) {
    return typeof origin === "string" && (ALLOWED_ORIGINS.has(origin) || LOCAL_ORIGIN.test(origin));
}

const CODE_LENGTH = 10;
const MAX_PAYLOAD_CHARS = 48_000_000;
const CODE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const SHORT_CODE = new RegExp(`^[A-Za-z0-9]{${CODE_LENGTH}}$`);
const PAYLOAD_CODE = /^OPTT1[GJ]\.[A-Za-z0-9_-]+$/;
const SHARE_IDENTITY = /^[A-Za-z0-9_-]{43}$/;

function cors(request) {
    const origin = request.headers.get("Origin");
    return isAllowedOrigin(origin) ? {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Vary": "Origin"
    } : {};
}

// The page embedding the challenge iframe — postMessage target for the proof.
function embedderOrigin(request) {
    try {
        const origin = new URL(request.headers.get("Referer") || "").origin;
        if (isAllowedOrigin(origin)) return origin;
    } catch (_) { /* no or malformed referrer */ }
    return PRIMARY_ORIGIN;
}

function json(request, body, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { ...cors(request), "Content-Type": "application/json; charset=UTF-8", "Cache-Control": "no-store" } });
}

function shareKey(code) {
    return `shares/${code}`;
}

function shareIndexKey(identity) {
    return `shares/index/${identity}`;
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

async function verifyTurnstile(request, secret, token) {
    if (typeof token !== "string" || token.length < 20 || token.length > 4096) return false;
    const form = new FormData();
    form.set("secret", secret);
    form.set("response", token);
    const remoteIp = request.headers.get("CF-Connecting-IP");
    if (remoteIp) form.set("remoteip", remoteIp);
    const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
    if (!response.ok) return false;
    const result = await response.json();
    return result?.success === true && result.hostname === new URL(request.url).hostname;
}

function challengePage(siteKey, embedder) {
    const target = JSON.stringify(embedder);
    return `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#10161c;color:#eef3f8;font:13px system-ui,sans-serif}main{display:grid;gap:10px;justify-items:center;padding:18px;text-align:center}</style><main><span>Verifying share request…</span><div class="cf-turnstile" data-sitekey="${siteKey}" data-callback="complete" data-error-callback="failed" data-expired-callback="failed"></div></main><script>const target=${target};function complete(token){parent.postMessage({type:"openplace-template-share-proof",token},target)}function failed(){parent.postMessage({type:"openplace-template-share-error",message:"Verification failed. Please try again."},target)}</script><script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>`;
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        const originAllowed = isAllowedOrigin(request.headers.get("Origin"));
        if (request.method === "OPTIONS") return originAllowed ? new Response(null, { status: 204, headers: cors(request) }) : json(request, { error: "Origin not allowed." }, 403);
        if (request.method === "GET" && url.pathname === "/") return json(request, { service: "openplace template sharing" });
        if (request.method === "GET" && url.pathname === "/v1/challenge") {
            const siteKey = String(env.TURNSTILE_SITE_KEY || "");
            if (!/^[A-Za-z0-9_-]+$/.test(siteKey) || !env.TURNSTILE_SECRET) return json(request, { error: "Sharing verification is not configured." }, 503);
            return new Response(challengePage(siteKey, embedderOrigin(request)), { headers: { "Content-Type": "text/html; charset=UTF-8", "Cache-Control": "no-store", "Content-Security-Policy": `default-src 'self'; script-src 'self' https://challenges.cloudflare.com 'unsafe-inline'; frame-src https://challenges.cloudflare.com; connect-src https://challenges.cloudflare.com; img-src https://challenges.cloudflare.com data:; style-src 'unsafe-inline'; frame-ancestors ${FRAME_ANCESTORS}` } });
        }
        if (request.method === "POST" && url.pathname === "/v1/share") {
            if (!originAllowed) return json(request, { error: "Origin not allowed." }, 403);
            const length = Number(request.headers.get("Content-Length") || 0);
            if (length > MAX_PAYLOAD_CHARS + 8192) return json(request, { error: "Share payload is too large." }, 413);
            let body;
            try { body = await request.json(); } catch (_) { return json(request, { error: "Request body must be valid JSON." }, 400); }
            const payload = body?.payload;
            const identity = body?.identity;
            if (typeof payload !== "string" || payload.length > MAX_PAYLOAD_CHARS || !PAYLOAD_CODE.test(payload)) return json(request, { error: "Share payload is invalid." }, 400);
            if (typeof identity !== "string" || !SHARE_IDENTITY.test(identity)) return json(request, { error: "Share identity is invalid." }, 400);
            if (!env.TURNSTILE_SECRET || !await verifyTurnstile(request, env.TURNSTILE_SECRET, body?.proof)) return json(request, { error: "Share verification failed." }, 403);
            const indexed = await env.SHARES.get(shareIndexKey(identity));
            if (indexed) {
                const code = (await indexed.text()).trim();
                if (SHORT_CODE.test(code) && await env.SHARES.head(shareKey(code))) return json(request, { code, reused: true });
            }
            for (let attempt = 0; attempt < 8; attempt++) {
                const code = randomCode();
                if (await env.SHARES.head(shareKey(code))) continue;
                const created = new Date().toISOString();
                await env.SHARES.put(shareKey(code), payload, { httpMetadata: { contentType: "text/plain; charset=UTF-8", cacheControl: "no-store" }, customMetadata: { created } });
                await env.SHARES.put(shareIndexKey(identity), code, { httpMetadata: { contentType: "text/plain; charset=UTF-8", cacheControl: "no-store" }, customMetadata: { created } });
                return json(request, { code, reused: false }, 201);
            }
            return json(request, { error: "Could not allocate a share code. Please try again." }, 503);
        }
        const match = url.pathname.match(/^\/v1\/share\/([A-Za-z0-9]{10})$/);
        if (request.method === "GET" && match) {
            if (!originAllowed) return json(request, { error: "Origin not allowed." }, 403);
            const object = await env.SHARES.get(shareKey(match[1]));
            if (!object) return json(request, { error: "Share code not found or expired." }, 404);
            return new Response(object.body, { headers: { ...cors(request), "Content-Type": "text/plain; charset=UTF-8", "Cache-Control": "no-store" } });
        }
        return json(request, { error: "Not found." }, 404);
    }
};