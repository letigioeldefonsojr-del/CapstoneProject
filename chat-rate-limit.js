// chat-rate-limit — per-person and per-address limits for the Almares 328 chat worker (security fix V-04).
//
// HOW TO ADD IT: paste this whole file into the top of the chat worker (the Cloudflare Worker named
// "almares-328-chat-proxy"), then add these lines in its fetch handler, AFTER the Firebase token has been
// checked (so `uid` is known) and BEFORE the call to the Claude API:
//
//     const limited = await checkChatLimit(request, env, uid, corsHeaders());   // corsHeaders(): the worker's own CORS headers
//     if (limited) return limited;                                              // answers 429 "too many requests"
//
// (If your worker keeps its CORS headers in another function or variable, pass that instead. If you keep this
// file separate, put `export` in front of `checkChatLimit` and import it.)
//
// Limits (change them here):
//   - one signed-in person:   8 messages a minute and 150 a day
//   - one network address:    20 messages a minute (covers people who make many accounts)
// Optional, for exact counts across all of Cloudflare: create a KV namespace, bind it to the worker as
// CHAT_LIMIT_KV (Settings > Bindings). Without it the counts are kept per worker instance, which is already
// enough to stop a script flooding the chat from one place.

const CHAT_LIMITS = {
  perUserMinute: { max: 8, seconds: 60 },
  perUserDay: { max: 150, seconds: 86400 },
  perIpMinute: { max: 20, seconds: 60 },
};
const chatHits = new Map(); // key -> [timestamps in ms]

async function countHit(env, key, seconds) {
  const now = Date.now();
  if (env && env.CHAT_LIMIT_KV) {
    // fixed window kept in KV: one counter per window
    const slot = Math.floor(now / (seconds * 1000));
    const kvKey = `chat:${key}:${slot}`;
    const used = parseInt((await env.CHAT_LIMIT_KV.get(kvKey)) || "0", 10) + 1;
    await env.CHAT_LIMIT_KV.put(kvKey, String(used), { expirationTtl: Math.max(60, seconds + 5) });
    return { used, retryAfter: Math.max(1, Math.ceil(((slot + 1) * seconds * 1000 - now) / 1000)) };
  }
  // sliding window kept in memory
  const from = now - seconds * 1000;
  const list = (chatHits.get(key) || []).filter((t) => t > from);
  list.push(now);
  chatHits.set(key, list);
  if (chatHits.size > 5000) {
    for (const [k, v] of chatHits) { if (!v.length || v[v.length - 1] < now - 86400000) chatHits.delete(k); }
  }
  return { used: list.length, retryAfter: Math.max(1, Math.ceil((list[0] + seconds * 1000 - now) / 1000)) };
}

// null = allowed. Otherwise a ready-made 429 Response.
async function checkChatLimit(request, env, uid, corsHeaders) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const checks = [
    [`ip:${ip}`, CHAT_LIMITS.perIpMinute],
    ...(uid ? [[`u:${uid}:m`, CHAT_LIMITS.perUserMinute], [`u:${uid}:d`, CHAT_LIMITS.perUserDay]] : []),
  ];
  for (const [key, rule] of checks) {
    const { used, retryAfter } = await countHit(env, key, rule.seconds);
    if (used > rule.max) {
      const daily = rule.seconds >= 86400;
      return new Response(JSON.stringify({
        ok: false, error: "rate_limited", retryAfter,
        message: daily
          ? "You've reached today's message limit for the chat. Please try again tomorrow."
          : "Too many requests. Please wait a moment before sending another message.",
      }), { status: 429, headers: { "Content-Type": "application/json", "Retry-After": String(retryAfter), ...(corsHeaders || {}) } });
    }
  }
  return null;
}
