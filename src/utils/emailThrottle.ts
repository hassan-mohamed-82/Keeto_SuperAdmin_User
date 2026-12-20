// Per-address throttle for outgoing auth emails (verification / password reset).
// Complements the per-IP rate limit in routes/user/auth.ts: an attacker rotating IPs
// still can't flood one inbox or burn through the SMTP daily quota with one address.
// In-memory: resets on restart and is per-process.

const COOLDOWN_MS = 60 * 1000;      // at most 1 email per address per minute
const WINDOW_MS = 60 * 60 * 1000;   // 1 hour window
const MAX_PER_WINDOW = 5;           // and 5 per address per hour

const sends = new Map<string, number[]>();

const normalize = (email: string) => String(email).trim().toLowerCase();

/** Returns 0 if an email may be sent now, otherwise seconds to wait. */
export const getEmailRetryAfter = (email: string): number => {
    const now = Date.now();
    const recent = (sends.get(normalize(email)) || []).filter((t) => now - t < WINDOW_MS);

    if (recent.length > 0) {
        const sinceLast = now - recent[recent.length - 1];
        if (sinceLast < COOLDOWN_MS) return Math.ceil((COOLDOWN_MS - sinceLast) / 1000);
    }
    if (recent.length >= MAX_PER_WINDOW) {
        return Math.ceil((recent[0] + WINDOW_MS - now) / 1000);
    }
    return 0;
};

export const recordEmailSend = (email: string) => {
    const key = normalize(email);
    const now = Date.now();
    const recent = (sends.get(key) || []).filter((t) => now - t < WINDOW_MS);
    recent.push(now);
    sends.set(key, recent);
};

// Drop expired entries so the map doesn't grow forever.
setInterval(() => {
    const now = Date.now();
    for (const [key, times] of sends) {
        if (times.every((t) => now - t >= WINDOW_MS)) sends.delete(key);
    }
}, 10 * 60 * 1000).unref();
