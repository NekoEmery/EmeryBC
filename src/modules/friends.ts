// Friends system — tags, beep history, name cache.
// All data stored in Player.ExtensionSettings.EmeryBC and synced to server
// so it's available across devices on next login.

import { getSettings, syncSettings } from "./bcUtils";
import { sendBeepViaBC } from "./bcSpeech";
import { getSharedRoom } from "./privateRooms";
import { getBeepShareRoom } from "./settings";

/**
 * Some BC mods (WCE, FBC, etc.) append metadata to beep messages in two forms:
 *   1. A JSON blob:  "hiya {"messageType":"Message","messageColor":"#EFB0E2"}"
 *   2. A private-use Unicode separator (U+E000–U+F8FF, e.g. U+E001) followed by
 *      the JSON, leaving a □ box character when only partially stripped.
 * Strip both so we display only the plain text.
 */
export function stripBeepMetadata(msg: string): string {
    // Pass 1 — strip trailing JSON metadata object appended by WCE/FBC/etc.
    // e.g. "hey {"messageType":"Message","messageColor":"#EFB0E2"}"
    const idx = msg.lastIndexOf("{");
    if (idx > 0) {
        try {
            const tail = msg.slice(idx).trim();
            const parsed = JSON.parse(tail);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                msg = msg.slice(0, idx).trim();
            }
        } catch { /* not valid JSON */ }
    }
    // Pass 2 — strip private-use area Unicode separators (U+E000..U+F8FF and
    // supplementary PUA as surrogate pairs) that mods insert before their metadata.
    // These render as hollow squares (□) in most fonts.
    msg = msg.replace(/[-][\s\S]*$/, "").trim();
    msg = msg.replace(/[\uDB80-\uDBFF][\uDC00-\uDFFF][\s\S]*$/, "").trim();
    // Pass 3 — strip EBC group routing tags.
    msg = msg.replace(/\n\[EBC Group "[^"]*" #[a-z0-9]{6}\]$/, "").trim();
    return msg;
}

export interface BeepEntry {
    from: number;       // sender member number
    to: number;         // recipient member number
    message: string;
    ts: number;         // unix ms timestamp
}


let syncTimer: ReturnType<typeof setTimeout> | null = null;
function sync(): void {
    if (syncTimer !== null) return; // already queued
    syncTimer = setTimeout(() => {
        syncTimer = null;
        syncSettings();
    }, 2000);
}

// -- Name cache ----------------------------------------------------------------

export function getCachedNames(): Record<string, string> {
    const v = getSettings().friendNames;
    return (v && typeof v === "object" && !Array.isArray(v)) ? v as Record<string, string> : {};
}

const MAX_NAME_CACHE = 500;
function _evictNameCache(dict: Record<string, string>): void {
    const keys = Object.keys(dict);
    if (keys.length > MAX_NAME_CACHE) {
        // Remove oldest entries (first keys inserted)
        for (const k of keys.slice(0, keys.length - MAX_NAME_CACHE)) delete dict[k];
    }
}

export function cacheName(memberNumber: number, name: string): void {
    const store = getSettings();
    if (!store.friendNames || typeof store.friendNames !== "object") store.friendNames = {};
    const d = store.friendNames as Record<string, string>;
    d[String(memberNumber)] = name;
    _evictNameCache(d);
    sync();
}

// -- Account name cache --------------------------------------------------------
// Stores the raw BC account name (.Name) separately from the display name
// (.Nickname). When a person uses a nickname, both are preserved so the
// friends list can show "Nickname (AccountName)" for easy identification.

export function getCachedAccountNames(): Record<string, string> {
    const v = getSettings().friendAccountNames;
    return (v && typeof v === "object" && !Array.isArray(v)) ? v as Record<string, string> : {};
}

export function cacheAccountName(memberNumber: number, accountName: string): void {
    const store = getSettings();
    if (!store.friendAccountNames || typeof store.friendAccountNames !== "object") store.friendAccountNames = {};
    const d = store.friendAccountNames as Record<string, string>;
    d[String(memberNumber)] = accountName;
    _evictNameCache(d);
    sync();
}

/** Returns the cached BC account name for this member, or null if unknown. */
export function getAccountName(memberNumber: number): string | null {
    return getCachedAccountNames()[String(memberNumber)] ?? null;
}

export function flushNameCache(): void { sync(); }

export function resolveName(memberNumber: number): string {
    try {
        const room = (window as unknown as Record<string, unknown>).ChatRoomCharacter as
            Array<{ MemberNumber?: number; Nickname?: string; Name?: string }> | undefined;
        const char = room?.find(c => c.MemberNumber === memberNumber);
        if (char) {
            const accountName = char.Name ?? "";
            const nickname    = char.Nickname?.trim() ?? "";
            // Always cache the raw account name so we can show it alongside nicknames
            if (accountName) cacheAccountName(memberNumber, accountName);
            const name = nickname || accountName || String(memberNumber);
            cacheName(memberNumber, name);
            return name;
        }
    } catch { /* ignore */ }
    // Prefer cached display name, then cached account name.
    const displayName = getCachedNames()[String(memberNumber)];
    if (displayName) return displayName;
    const accountName = getCachedAccountNames()[String(memberNumber)];
    if (accountName) return accountName;
    // Last resort: BC's own FriendNames map, populated at login from the server's
    // LZ-compressed friend name store. Covers offline friends EBC hasn't seen yet.
    try {
        const bcNames = (Player as unknown as { FriendNames?: Map<number, string> }).FriendNames;
        if (bcNames instanceof Map) {
            const bcName = bcNames.get(memberNumber);
            if (bcName) {
                cacheName(memberNumber, bcName);
                cacheAccountName(memberNumber, bcName);
                return bcName;
            }
        }
    } catch { /* ignore */ }
    return `#${memberNumber}`;
}

// -- Friend list ---------------------------------------------------------------

export function getFriendList(): number[] {
    try {
        const fl = Player.FriendList;
        return Array.isArray(fl) ? [...(fl as number[])] : [];
    } catch { return []; }
}

// BC AccountQueryResult (Query: "OnlineFriends") sends per entry:
//   Type, MemberNumber, MemberName,
//   ChatRoomSpace  — room space if public room, null otherwise
//   ChatRoomName   — room name if public room, null otherwise
//   Private        — true if friend is in a private/restricted room, undefined otherwise
// Both ChatRoomName and ChatRoomSpace are null for BOTH private rooms and lobby,
// so the Private field is the only reliable way to distinguish the two.
export interface FriendOnlineInfo {
    roomName?: string;   // non-empty = public room name; undefined = private or lobby
    roomSpace?: string;  // non-empty = public room space; undefined = private or lobby
    isPrivate?: boolean; // true = friend is in a private/restricted room
    /** roomName came from the friend sharing it, not from the server. */
    sharedPrivate?: boolean;
}

// Set of member numbers BC reports as online (updated via AccountQueryResult hook)
const onlineSet = new Set<number>();
const onlineInfo = new Map<number, FriendOnlineInfo>();

// Messages sent while recipient was offline — re-delivered when they come online.
// BC's server drops beeps to offline players, so we queue them here and resend
// once we detect the recipient came online via AccountQueryResult.
// The queue is persisted to localStorage so it survives page reloads (48h TTL).
const pendingOfflineMessages = new Map<number, string[]>();
const pendingOfflineQueuedAt = new Map<number, number>(); // first-queued timestamp per member

// The queue key is scoped per account: localStorage is shared by every BC
// account in this browser, and a shared queue made a SECOND account re-deliver
// the first account's messages under its own name (wrong sender shown).
const OFFLINE_QUEUE_LS_BASE = "EBC_offlineQueue";
const OFFLINE_QUEUE_TTL_MS  = 48 * 60 * 60 * 1000; // 48 hours

function offlineQueueKey(): string | null {
    try {
        const num = typeof Player !== "undefined" ? Player?.MemberNumber : undefined;
        return typeof num === "number" && num > 0 ? `${OFFLINE_QUEUE_LS_BASE}_${num}` : null;
    } catch { return null; }
}

function persistOfflineQueue(): void {
    try {
        const key = offlineQueueKey();
        if (!key) return; // not logged in yet - nothing to persist
        const obj: Record<string, { messages: string[]; ts: number }> = {};
        for (const [num, msgs] of pendingOfflineMessages) {
            obj[String(num)] = { messages: msgs, ts: pendingOfflineQueuedAt.get(num) ?? Date.now() };
        }
        if (Object.keys(obj).length === 0) {
            localStorage.removeItem(key);
        } else {
            localStorage.setItem(key, JSON.stringify(obj));
        }
    } catch { /* ignore */ }
}

// Restore the persisted offline queue - retries until the player is logged in
// (the per-account key needs Player.MemberNumber). Entries older than 48h are
// discarded. The old shared key is migrated once, to whichever account logs in
// first, then deleted so a second account can never re-deliver it.
void (function restoreOfflineQueue() {
    try {
        const key = offlineQueueKey();
        if (!key) { setTimeout(restoreOfflineQueue, 2000); return; }
        const legacy = localStorage.getItem(OFFLINE_QUEUE_LS_BASE);
        if (legacy) {
            if (!localStorage.getItem(key)) localStorage.setItem(key, legacy);
            localStorage.removeItem(OFFLINE_QUEUE_LS_BASE);
        }
        const raw = localStorage.getItem(key);
        if (!raw) return;
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
        const now = Date.now();
        for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
            const num = Number(key);
            if (!num || isNaN(num)) continue;
            const v = val as { messages?: unknown; ts?: unknown };
            if (!Array.isArray(v?.messages) || typeof v?.ts !== "number") continue;
            if (now - v.ts > OFFLINE_QUEUE_TTL_MS) continue; // expired, discard
            const msgs = (v.messages as unknown[]).filter((m): m is string => typeof m === "string");
            if (msgs.length === 0) continue;
            pendingOfflineMessages.set(num, msgs);
            pendingOfflineQueuedAt.set(num, v.ts);
        }
    } catch { /* ignore */ }
})();

function markPendingMessage(memberNumber: number, message: string): void {
    if (onlineSet.has(memberNumber)) return;
    const queue = pendingOfflineMessages.get(memberNumber) ?? [];
    if (queue.length === 0) pendingOfflineQueuedAt.set(memberNumber, Date.now());
    queue.push(message);
    pendingOfflineMessages.set(memberNumber, queue);
    persistOfflineQueue();
}

/** Cleaned texts of messages still queued for offline delivery to this member.
 *  Cleaned the same way addBeepEntry cleans history entries, so the values
 *  compare equal to stored BeepEntry.message - used by the beep window to mark
 *  undelivered bubbles. */
export function getPendingMessagesCleaned(memberNumber: number): string[] {
    const raw = pendingOfflineMessages.get(memberNumber) ?? [];
    return raw.map(m => stripBeepMetadata(m).slice(0, 1000));
}

/** Cancels ONE queued offline message whose cleaned text matches.
 *  Returns true if a queue entry was removed. */
export function cancelPendingMessage(memberNumber: number, cleanedText: string): boolean {
    const raw = pendingOfflineMessages.get(memberNumber);
    if (!raw) return false;
    const i = raw.findIndex(m => stripBeepMetadata(m).slice(0, 1000) === cleanedText);
    if (i === -1) return false;
    raw.splice(i, 1);
    if (raw.length === 0) {
        pendingOfflineMessages.delete(memberNumber);
        pendingOfflineQueuedAt.delete(memberNumber);
    }
    persistOfflineQueue();
    return true;
}

// Fired when a member's queued offline messages are handed to the server for
// re-delivery (they came online) - lets the beep window drop its ⏳ markers.
let _onQueueDelivered: ((memberNumber: number) => void) | null = null;
export function setQueueDeliveredCallback(cb: (memberNumber: number) => void): void {
    _onQueueDelivered = cb;
}

// Timestamp when this module was first loaded — used to add a startup grace
// window before offline messages are re-delivered so EBC's burst of beeps
// doesn't stack on top of BC's own login traffic and trip the rate limiter.
const _moduleLoadTime = Date.now();

// Persistent EBC version cache — survives script reloads.
// Stored as { [memberNumber]: { v: string, ts: number } } in localStorage.
// Entries older than 48 hours are pruned on load and on write.
const EBC_VER_CACHE_KEY = "EBC_ebcVersionCache";
const EBC_VER_TTL_MS    = 48 * 3600 * 1000;

type VerCacheStore = Record<string, { v: string; ts: number }>;

function loadVerCacheStore(): VerCacheStore {
    try {
        const raw = localStorage.getItem(EBC_VER_CACHE_KEY);
        if (!raw) return {};
        const parsed = JSON.parse(raw) as VerCacheStore;
        const now = Date.now();
        let pruned = false;
        for (const key of Object.keys(parsed)) {
            if (now - (parsed[key]?.ts ?? 0) > EBC_VER_TTL_MS) { delete parsed[key]; pruned = true; }
        }
        if (pruned) try { localStorage.setItem(EBC_VER_CACHE_KEY, JSON.stringify(parsed)); } catch { /* ignore */ }
        return parsed;
    } catch { return {}; }
}

// In-memory mirror populated from localStorage on module load
const ebcVersionCache = new Map<number, string>(
    Object.entries(loadVerCacheStore()).map(([k, e]) => [Number(k), e.v])
);

export function cacheEBCVersion(memberNumber: number, version: string): void {
    if (ebcVersionCache.get(memberNumber) === version) return; // no-op if unchanged
    ebcVersionCache.set(memberNumber, version);
    try {
        const store = loadVerCacheStore();
        store[String(memberNumber)] = { v: version, ts: Date.now() };
        localStorage.setItem(EBC_VER_CACHE_KEY, JSON.stringify(store));
    } catch { /* ignore */ }
}

export function getEBCVersion(memberNumber: number): string | null {
    return ebcVersionCache.get(memberNumber) ?? null;
}

// Who has finished every achievement. Memory only, on purpose: it arrives with
// the presence marker whenever you share a room, and someone's progress is
// theirs to broadcast rather than ours to remember about them.
const ebcCompleteCache = new Set<number>();

export function cacheEBCComplete(memberNumber: number, complete: boolean): void {
    if (complete) ebcCompleteCache.add(memberNumber);
    else ebcCompleteCache.delete(memberNumber);
}

/** True when this person has told us they finished every achievement. */
export function isEBCComplete(memberNumber: number): boolean {
    return ebcCompleteCache.has(memberNumber);
}

// Everything but the Emery set - the simpler of the two rewards.
const ebcCoreCache = new Set<number>();

export function cacheEBCCore(memberNumber: number, core: boolean): void {
    if (core) ebcCoreCache.add(memberNumber);
    else ebcCoreCache.delete(memberNumber);
}

export function isEBCCore(memberNumber: number): boolean {
    return ebcCoreCache.has(memberNumber);
}

// Overall achievement percentage, as broadcast with their presence. Memory only
// for the same reason as the completion flag - it is theirs, and it changes.
const ebcAchPct = new Map<number, number>();

export function cacheEBCAchPct(memberNumber: number, pct: number | null): void {
    if (pct === null || !Number.isFinite(pct)) ebcAchPct.delete(memberNumber);
    else ebcAchPct.set(memberNumber, Math.max(0, Math.min(100, Math.round(pct))));
}

/** Their achievement percentage, or null if they have not told us. */
export function getEBCAchPct(memberNumber: number): number | null {
    return ebcAchPct.get(memberNumber) ?? null;
}

export function updateOnlineFriends(entries: Array<Record<string, unknown>>): void {
    const prevOnline = new Set(onlineSet);
    onlineSet.clear();
    onlineInfo.clear();
    for (const r of entries) {
        const n = typeof r.MemberNumber === "number" ? r.MemberNumber : 0;
        if (!n) continue;
        onlineSet.add(n);
        onlineInfo.set(n, {
            roomName:  typeof r.ChatRoomName  === "string" ? r.ChatRoomName  : undefined,
            roomSpace: typeof r.ChatRoomSpace === "string" ? r.ChatRoomSpace : undefined,
            isPrivate: r.Private === true,
        });
    }
    // Record last-seen for anyone who just went offline — batched into a single
    // ServerPlayerExtensionSettingsSync call to avoid rate-limiting on large rooms.
    const nowOffline = [...prevOnline].filter(num => !onlineSet.has(num));
    if (nowOffline.length > 0) {
        try {
            const store = getSettings();
            const data = getLastSeenMap();
            const now = Date.now();
            for (const num of nowOffline) data[String(num)] = now;
            evictLastSeen(data);
            store.lastSeen = data;
            sync();
        } catch { /* ignore */ }
    }

    // Notify for watched friends who just came online.
    // Skip the very first call after load (prevOnline is empty = not yet populated).
    if (prevOnline.size > 0 && _onFriendCameOnline) {
        const watchList = getOnlineWatchList();
        if (watchList.length > 0) {
            // Build a name map directly from entries — avoids cache-miss issues on first login.
            const entryNames = new Map<number, string>();
            for (const r of entries) {
                const n = typeof r.MemberNumber === "number" ? r.MemberNumber : 0;
                const name = typeof r.MemberName === "string" && r.MemberName ? r.MemberName : null;
                if (n && name) entryNames.set(n, name);
            }
            for (const num of watchList) {
                if (onlineSet.has(num) && !prevOnline.has(num)) {
                    // Capture the fallback name now (from entries), but delay the callback
                    // by one tick so BC's own AccountQueryResult handler has run first and
                    // Player.FriendNames is fully populated — then showOnlineToast can read
                    // the authoritative name directly from there.
                    const fallbackName = entryNames.get(num) ?? getCachedNames()[String(num)] ?? getCachedAccountNames()[String(num)] ?? `#${num}`;
                    const cb = _onFriendCameOnline;
                    window.setTimeout(() => { try { cb?.(num, fallbackName); } catch { /* ignore */ } }, 0);
                }
            }
        }
    }

    // Re-deliver any messages that were sent while the recipient was offline.
    // BC drops beeps to offline players, so we resend the originals now that they're back.
    // Messages are staggered 350 ms apart to avoid burst-sending.  A startup grace
    // window (up to 10 s after module load) adds extra headroom so EBC's re-delivery
    // doesn't compound with BC's own login traffic and trip the server rate limiter.
    let queueChanged = false;
    const ageMs = Date.now() - _moduleLoadTime;
    const startupGrace = ageMs < 10_000 ? 10_000 - ageMs : 0;
    let redeliverySlot = 0; // incremented per message across all recipients

    for (const [num, msgs] of pendingOfflineMessages) {
        if (onlineSet.has(num) && !prevOnline.has(num)) {
            pendingOfflineMessages.delete(num);
            pendingOfflineQueuedAt.delete(num);
            queueChanged = true;
            for (const msg of msgs) {
                const delay = startupGrace + redeliverySlot * 350;
                redeliverySlot++;
                window.setTimeout(() => {
                    try {
                        // Same routing as sendBeep - a rule active at delivery
                        // time must still apply to a message queued earlier.
                        sendBeepViaBC(num, msg, false);
                    } catch { /* ignore */ }
                }, delay);
            }
            try { _onQueueDelivered?.(num); } catch { /* ignore */ }
        }
    }
    if (queueChanged) persistOfflineQueue();
}

export function getFriendOnlineInfo(memberNumber: number): FriendOnlineInfo | undefined {
    const info = onlineInfo.get(memberNumber);
    if (!info) return info;
    // The server strips the name of a private room. If they chose to share it
    // with us, fill it in here so every list picks it up rather than each
    // display site having to know about sharing.
    if (info.isPrivate && !info.roomName) {
        const shared = getSharedRoom(memberNumber);
        if (shared?.name) {
            return { ...info, roomName: shared.name, roomSpace: shared.space || info.roomSpace, sharedPrivate: true };
        }
    }
    return info;
}

export type FriendStatus = "room" | "online" | "away";

export function getFriendStatus(memberNumber: number): FriendStatus {
    try {
        const room = (window as unknown as Record<string, unknown>).ChatRoomCharacter as
            Array<{ MemberNumber?: number }> | undefined;
        if (room?.some(c => c.MemberNumber === memberNumber)) return "room";
    } catch { /* ignore */ }
    if (onlineSet.has(memberNumber)) return "online";
    return "away";
}

// -- Last seen -----------------------------------------------------------------
// Stored in Player.ExtensionSettings.EmeryBC.lastSeen (server-synced, cross-device).
// On first load, existing localStorage data is merged in so no history is lost
// (localStorage values only fill gaps; server data always wins for conflicts).
// Capped at 300 entries — oldest timestamps are evicted when over cap.

const EBC_LAST_SEEN_LEGACY_KEY = "EBC_lastSeen"; // legacy localStorage key (migration only)
const LAST_SEEN_CAP = 300;

function getLastSeenMap(): Record<string, number> {
    try {
        const store = getSettings();
        // One-time migration from localStorage → ExtensionSettings
        if (!store.lastSeenMigrated) {
            try {
                const raw = localStorage.getItem(EBC_LAST_SEEN_LEGACY_KEY);
                if (raw) {
                    const p = JSON.parse(raw) as unknown;
                    if (p && typeof p === "object" && !Array.isArray(p)) {
                        const existing: Record<string, number> =
                            (store.lastSeen && typeof store.lastSeen === "object" && !Array.isArray(store.lastSeen))
                            ? (store.lastSeen as Record<string, number>)
                            : {};
                        for (const [k, v] of Object.entries(p as Record<string, unknown>)) {
                            if (typeof v === "number" && !(k in existing)) existing[k] = v;
                        }
                        store.lastSeen = existing;
                    }
                }
            } catch { /* ignore */ }
            store.lastSeenMigrated = true;
            // Sync will happen on the next recordLastSeen() call
        }
        const v = store.lastSeen;
        if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, number>;
        if (!store.lastSeen) store.lastSeen = {};
        return store.lastSeen as Record<string, number>;
    } catch { /* ignore */ }
    return {};
}

function evictLastSeen(data: Record<string, number>): void {
    const entries = Object.entries(data);
    if (entries.length <= LAST_SEEN_CAP) return;
    entries.sort((a, b) => a[1] - b[1]); // oldest first
    const toEvict = entries.length - LAST_SEEN_CAP;
    for (let i = 0; i < toEvict; i++) delete data[entries[i][0]];
}

export function recordLastSeen(memberNumber: number): void {
    try {
        const store = getSettings();
        const data = getLastSeenMap();
        data[String(memberNumber)] = Date.now();
        evictLastSeen(data);
        store.lastSeen = data;
        sync();
    } catch { /* ignore */ }
}

export function getLastSeen(memberNumber: number): number | null {
    try {
        const data = getLastSeenMap();
        const ts = data[String(memberNumber)];
        return typeof ts === "number" ? ts : null;
    } catch { return null; }
}

// -- Friend since --------------------------------------------------------------
// Records the first time EBC observed each member number in Player.FriendList.
// Stored in ExtensionSettings.EmeryBC.friendSince (server-synced, cross-device).
// Call syncFriendsSince() each time the friend list is freshly available
// (e.g. on AccountQueryResult) so newly added friends are recorded promptly.

export function syncFriendsSince(): void {
    try {
        const store = getSettings();
        if (!store.friendSince || typeof store.friendSince !== "object" || Array.isArray(store.friendSince)) {
            store.friendSince = {};
        }
        const map = store.friendSince as Record<string, number>;
        const fl = getFriendList();
        let changed = false;
        const now = Date.now();
        for (const num of fl) {
            const key = String(num);
            if (!map[key]) {
                map[key] = now;
                changed = true;
            }
        }
        if (changed) sync();
    } catch { /* ignore */ }
}

export function getFriendSince(memberNumber: number): number | null {
    try {
        const store = getSettings();
        if (!store.friendSince || typeof store.friendSince !== "object" || Array.isArray(store.friendSince)) {
            store.friendSince = {};
        }
        const map = store.friendSince as Record<string, number>;
        const key = String(memberNumber);
        if (typeof map[key] === "number") return map[key];
        // No record yet — stamp right now if they're actually in our friend list
        // (covers friends added before this EBC version and any timing gaps)
        if (getFriendList().includes(memberNumber)) {
            map[key] = Date.now();
            sync();
            return map[key];
        }
        return null;
    } catch { return null; }
}

export function formatLastSeen(ts: number): string {
    const diff = Date.now() - ts;
    const sec  = Math.floor(diff / 1000);
    const min  = Math.floor(sec  / 60);
    const hr   = Math.floor(min  / 60);
    const day  = Math.floor(hr   / 24);
    if (sec < 60)  return "just now";
    if (min < 60)  return `${min}m ago`;
    if (hr  < 24)  return `${hr}h ago`;
    const d = new Date(ts);
    // Calendar days, not elapsed hours. 30 hours ago can be two dates back, and
    // calling that "yesterday" is simply wrong - which is what was reported.
    const midnight = (x: Date): number => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const daysBack = Math.round((midnight(new Date()) - midnight(d)) / 86_400_000);
    if (daysBack === 1) return "yesterday";
    if (daysBack < 7)   return ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"][d.getDay()];
    return `${d.getDate()}/${d.getMonth() + 1}`;
}

// -- Pinned friends ------------------------------------------------------------

export function getPinnedFriends(): number[] {
    const v = getSettings().pinnedFriends;
    return Array.isArray(v) ? (v as number[]) : [];
}

export function isFriendPinned(memberNumber: number): boolean {
    return getPinnedFriends().includes(memberNumber);
}

export function togglePinFriend(memberNumber: number): boolean {
    const store = getSettings();
    const list = getPinnedFriends();
    const idx = list.indexOf(memberNumber);
    if (idx >= 0) list.splice(idx, 1);
    else list.unshift(memberNumber);
    store.pinnedFriends = list;
    sync();
    return idx < 0; // true = now pinned
}

// -- Online watch list --------------------------------------------------------

let _onFriendCameOnline: ((memberNumber: number, name: string) => void) | null = null;

export function setOnFriendCameOnlineCallback(fn: (memberNumber: number, name: string) => void): void {
    _onFriendCameOnline = fn;
}

export function getOnlineWatchList(): number[] {
    const v = getSettings().onlineWatchList;
    return Array.isArray(v) ? (v as number[]) : [];
}

export function isOnWatchList(memberNumber: number): boolean {
    return getOnlineWatchList().includes(memberNumber);
}

export function toggleOnlineWatch(memberNumber: number): boolean {
    const store = getSettings();
    const list = getOnlineWatchList();
    const idx = list.indexOf(memberNumber);
    if (idx >= 0) list.splice(idx, 1);
    else list.unshift(memberNumber);
    store.onlineWatchList = list;
    sync();
    return idx < 0; // true = now watching
}

// -- Tags ----------------------------------------------------------------------

export interface FriendTag {
    text: string;
    color: string; // hex e.g. "#cf6f98"
    locked?: true;  // hardcoded system tag — never stored, never removable
}

// Hardcoded entries that are permanently shown for specific members regardless of
// whether they are in Player.FriendList. Tags cannot be removed or stored.
//
// viewerOnly: if set, the entry is only active when Player.MemberNumber equals
// this value — so each side of a relationship sees only the tag meant for them.
interface LockedEntry {
    tag: FriendTag;
    displayName: string; // fallback display name when not in room / name cache
    viewerOnly?: number; // restrict to a specific player's client (optional)
}

const LOCKED_ENTRIES = new Map<number, LockedEntry>([
    // On Lucy's client (#230466) only: Emery (#130267) shows ♛ Mistress
    [130267, {
        tag:         { text: "♛ Mistress", color: "#FFD700", locked: true },
        displayName: "Emery",
        viewerOnly:  230466,
    }],
]);

/** Whether a locked entry is active for the currently logged-in player. */
function lockedEntryActive(entry: LockedEntry): boolean {
    try {
        if (entry.viewerOnly === undefined) return true;
        return Player?.MemberNumber === entry.viewerOnly;
    } catch { return false; }
}

/**
 * Returns the locked (permanent, non-removable) tag for a member, or null if none.
 */
export function getLockedTag(memberNumber: number): FriendTag | null {
    const entry = LOCKED_ENTRIES.get(memberNumber);
    if (!entry || !lockedEntryActive(entry)) return null;
    return entry.tag;
}

/**
 * Returns every member number that has a locked tag entry visible to the
 * current player, mapped to their hardcoded fallback display name.
 */
export function getLockedTagMembers(): Map<number, string> {
    const out = new Map<number, string>();
    for (const [num, entry] of LOCKED_ENTRIES) {
        if (lockedEntryActive(entry)) out.set(num, entry.displayName);
    }
    return out;
}

function migrateTagValue(v: unknown): FriendTag[] {
    if (Array.isArray(v)) return v as FriendTag[];
    if (typeof v === "string" && v.trim()) return [{ text: v.trim(), color: "#cf6f98" }];
    return [];
}

export function getFriendTagList(memberNumber: number): FriendTag[] {
    const store = getSettings();
    const raw = store.friendTags;
    const userTags: FriendTag[] = (!raw || typeof raw !== "object" || Array.isArray(raw))
        ? []
        : migrateTagValue((raw as Record<string, unknown>)[String(memberNumber)]);
    // Locked tag always comes first and is never stored — prepend it at read time.
    // getLockedTag() already checks viewerOnly, so no extra filter needed here.
    const lockedTag = getLockedTag(memberNumber);
    return lockedTag ? [lockedTag, ...userTags] : userTags;
}

export function setFriendTagList(memberNumber: number, tagList: FriendTag[]): void {
    // Strip any locked tags before saving — they must never enter storage
    const toSave = tagList.filter(t => !t.locked);
    const store = getSettings();
    if (!store.friendTags || typeof store.friendTags !== "object") store.friendTags = {};
    const tags = store.friendTags as Record<string, unknown>;
    if (toSave.length > 0) tags[String(memberNumber)] = toSave;
    else delete tags[String(memberNumber)];
    sync();
}

// -- Beep history --------------------------------------------------------------

const MAX_ENTRIES = 100; // 100 entries × up to 1 KB each ≈ 100 KB max for history

export function getBeepHistory(): BeepEntry[] {
    const v = getSettings().beepHistory;
    return Array.isArray(v) ? (v as BeepEntry[]) : [];
}

export function addBeepEntry(entry: BeepEntry): void {
    const store = getSettings();
    const history = getBeepHistory();
    // Strip mod metadata before persisting — WCE/FBC append large JSON blobs to
    // messages that bloat stored history. stripBeepMetadata removes those blobs,
    // so the 1000-char cap here only guards against truly pathological inputs.
    const cleaned = stripBeepMetadata(entry.message).slice(0, 1000);
    history.push({ ...entry, message: cleaned });
    if (history.length > MAX_ENTRIES) history.splice(0, history.length - MAX_ENTRIES);
    store.beepHistory = history;
    sync();
}

/**
 * One-time repair for history doubled by the send path being logged twice.
 * Both copies were written microseconds apart, so a 2 second window with an
 * identical sender, recipient and text is safe: a person cannot send the same
 * message to the same person twice that fast, and the deliberate case (sending
 * something twice on purpose) takes longer than that to type or click.
 * Only messages you SENT are considered - incoming beeps were never affected.
 */
export function dedupeSentBeeps(): number {
    try {
        const store = getSettings();
        if ((store as Record<string, unknown>).beepDedupeDone === true) return 0;
        const history = getBeepHistory();
        const self = Player.MemberNumber ?? 0;
        const kept: BeepEntry[] = [];
        let removed = 0;
        for (const e of history) {
            const dupe = e.from === self && kept.some(k =>
                k.from === e.from && k.to === e.to && k.message === e.message &&
                Math.abs(k.ts - e.ts) < 2000);
            if (dupe) { removed++; continue; }
            kept.push(e);
        }
        (store as Record<string, unknown>).beepDedupeDone = true;
        if (removed > 0) store.beepHistory = kept;
        syncSettings();
        return removed;
    } catch { return 0; }
}

export function getConversation(memberNumber: number): BeepEntry[] {
    const self = Player.MemberNumber ?? 0;
    return getBeepHistory().filter(e =>
        (e.from === memberNumber && e.to === self) ||
        (e.from === self && e.to === memberNumber),
    );
}

/** Removes ONE beep history entry, matched by from/to/ts/message. */
export function deleteBeepEntry(entry: BeepEntry): void {
    const store = getSettings();
    const history = getBeepHistory();
    const i = history.findIndex(e =>
        e.from === entry.from && e.to === entry.to &&
        e.ts === entry.ts && e.message === entry.message);
    if (i === -1) return;
    history.splice(i, 1);
    store.beepHistory = history;
    sync();
}

/** Removes all beep history entries between the local player and the given member. */
export function clearConversation(memberNumber: number): void {
    const self = Player.MemberNumber ?? 0;
    const store = getSettings();
    const history = getBeepHistory();
    store.beepHistory = history.filter(e =>
        !((e.from === memberNumber && e.to === self) ||
          (e.from === self && e.to === memberNumber))
    );
    sync();
}

// -- Character bundle store ----------------------------------------------------
// Stores stripped raw server bundles so profiles can be opened via CharacterLoadOnline.
//
// Two tiers:
//   1. sessionCharacterBundles (Map) — fast in-memory, current session only.
//   2. localStorage (EBC_bundle_<num>) — persists across reloads so People Met
//      entries from previous sessions can also open their profile.
//
// We hook ChatRoomSync/SyncSingle/MemberJoin (matching WCE) rather than
// CharacterRefresh because only those fire with the raw server-format bundle
// (string `ID` field, raw Appearance array) that CharacterLoadOnline expects.
//
// Large / privacy-sensitive fields are stripped before storage.
// localStorage cap: 100 entries (oldest evicted), tracked by EBC_bundle_idx.

const BUNDLE_STRIP_FIELDS = [
    "Inventory", "BlockItems", "LimitedItems", "FavoriteItems",
    "ActivePose", "ArousalSettings", "OnlineSharedSettings",
    "WhiteList", "BlackList", "Crafting",
];

const BUNDLE_LS_MAX = 100;
const BUNDLE_IDX_KEY = "EBC_bundle_idx";

// Tier 1: fast in-memory cache for the current session.
const sessionCharacterBundles = new Map<number, unknown>();

function readBundleIndex(): number[] {
    try {
        const raw = localStorage.getItem(BUNDLE_IDX_KEY);
        if (!raw) return [];
        return JSON.parse(raw) as number[];
    } catch { return []; }
}

function writeBundleIndex(idx: number[]): void {
    try { localStorage.setItem(BUNDLE_IDX_KEY, JSON.stringify(idx)); } catch { /* ignore */ }
}

function writeBundleToLS(num: number, bundle: Record<string, unknown>): void {
    try {
        localStorage.setItem(`EBC_bundle_${num}`, JSON.stringify(bundle));
        const idx = readBundleIndex().filter(n => n !== num);
        idx.push(num);
        if (idx.length > BUNDLE_LS_MAX) {
            const evicted = idx.splice(0, idx.length - BUNDLE_LS_MAX);
            for (const old of evicted) {
                try { localStorage.removeItem(`EBC_bundle_${old}`); } catch { /* ignore */ }
            }
        }
        writeBundleIndex(idx);
    } catch { /* ignore */ }
}

function readBundleFromLS(num: number): unknown | null {
    try {
        const raw = localStorage.getItem(`EBC_bundle_${num}`);
        return raw ? JSON.parse(raw) as unknown : null;
    } catch { return null; }
}

/**
 * Store the raw server bundle for an online character.
 * Writes to both the in-memory session cache and localStorage.
 */
export function storeRawBundle(data: unknown): void {
    try {
        const d = data as Record<string, unknown>;
        const num = typeof d.MemberNumber === "number" ? d.MemberNumber : 0;
        if (!num) return;
        const bundle: Record<string, unknown> = { ...d };
        for (const f of BUNDLE_STRIP_FIELDS) delete bundle[f];
        sessionCharacterBundles.set(num, bundle);
        writeBundleToLS(num, bundle);
    } catch { /* ignore */ }
}

/**
 * Retrieve a stored bundle — session cache first, then localStorage fallback.
 */
export async function getCharacterBundle(memberNumber: number): Promise<unknown | null> {
    const session = sessionCharacterBundles.get(memberNumber);
    if (session !== undefined) return session;
    return readBundleFromLS(memberNumber);
}

/** Synchronous check — true if a session bundle exists for this member. */
export function hasSessionBundle(memberNumber: number): boolean {
    return sessionCharacterBundles.has(memberNumber);
}

// -- Blocked messages ----------------------------------------------------------
// When a recipient runs a rule addon that forbids them receiving beeps, their
// client silently drops ours and beeps back an automatic reply. Before this,
// our copy sat in the conversation looking delivered, and the offline queue
// would happily retry it forever. Blocked timestamps are kept on the device -
// they are a local display detail, not worth account-sync budget.

const BLOCKED_LS = "EBC_blockedBeeps";
/** Who refused a message: their rules, or your own. */
export type BlockedBy = "them" | "you";
const MAX_BLOCKED = 300;
let _blocked: Map<number, BlockedBy> | null = null;

function blockedMap(): Map<number, BlockedBy> {
    if (_blocked) return _blocked;
    _blocked = new Map<number, BlockedBy>();
    try {
        const raw = localStorage.getItem(BLOCKED_LS);
        const parsed = raw ? JSON.parse(raw) as unknown[] : [];
        for (const item of parsed) {
            // Older builds stored a bare list of timestamps, all of which meant
            // "the recipient refused it" - that was the only case back then.
            if (typeof item === "number") _blocked.set(item, "them");
            else if (Array.isArray(item) && typeof item[0] === "number") {
                _blocked.set(item[0], item[1] === "you" ? "you" : "them");
            }
        }
    } catch { /* ignore */ }
    return _blocked;
}

function saveBlocked(): void {
    try {
        const all = [...blockedMap().entries()].sort((a, b) => b[0] - a[0]).slice(0, MAX_BLOCKED);
        _blocked = new Map(all);
        localStorage.setItem(BLOCKED_LS, JSON.stringify(all));
    } catch { /* ignore */ }
}

/** Who refused this sent message, or null if it went through. */
export function isBeepBlocked(entry: BeepEntry): BlockedBy | null {
    return blockedMap().get(entry.ts) ?? null;
}

/** Records that a message we just wrote to history never left. */
export function markBeepBlocked(ts: number, by: BlockedBy): void {
    blockedMap().set(ts, by);
    saveBlocked();
}

/**
 * Flags the newest message we sent this person as refused, and drops any queued
 * copy so the offline re-delivery loop stops retrying something their rules will
 * reject again. Returns true if a message was found to flag.
 */
export function markLastSentBlocked(memberNumber: number): boolean {
    const self = Player.MemberNumber ?? 0;
    const convo = getConversation(memberNumber);
    for (let i = convo.length - 1; i >= 0; i--) {
        const e = convo[i];
        if (e.from !== self || e.to !== memberNumber) continue;
        if (blockedMap().has(e.ts)) return false;   // already flagged, don't walk further back
        blockedMap().set(e.ts, "them");
        saveBlocked();
        try { cancelPendingMessage(memberNumber, stripBeepMetadata(e.message)); } catch { /* ignore */ }
        return true;
    }
    return false;
}

// -- Sending -------------------------------------------------------------------

export function sendBeep(memberNumber: number, message: string): void {
    // Protocol payloads are addon sync, not speech. They keep the direct socket
    // so rules never mangle EBC's internals, and they stay out of the IM window
    // and the offline queue. Everything the person actually typed goes through
    // BC's function instead, where rule addons can see and refuse it.
    const isProtocol = message.startsWith("[EBC-");
    if (isProtocol) {
        try {
            ServerSend("AccountBeep", { MemberNumber: memberNumber, Message: message, BeepType: "", IsSecret: false });
        } catch { /* ignore */ }
        return;
    }

    let delivered = true;
    try {
        delivered = sendBeepViaBC(memberNumber, message, getBeepShareRoom());
    } catch { /* ignore */ }

    const ts = Date.now();
    // A rule of YOUR OWN stopped this one. Keep it in the conversation rather
    // than letting it vanish out of the box with no trace, but mark it as never
    // sent and never queue it - the rule will refuse it again just the same.
    if (!delivered) {
        addBeepEntry({ from: Player.MemberNumber ?? 0, to: memberNumber, message, ts });
        markBeepBlocked(ts, "you");
        return;
    }
    markPendingMessage(memberNumber, message);
    addBeepEntry({
        from: Player.MemberNumber ?? 0,
        to: memberNumber,
        message,
        ts,
    });
}


// =============================================================================
// Group chats
// Group messages are broadcast to all members as individual beeps, with an EBC
// routing tag appended so EBC users can route them to the group window.
// Non-EBC users see: "message text\n[EBC Group "Name" #id]" — readable enough.
// =============================================================================

export interface EBCGroup {
    id: string;        // 6-char random alphanumeric routing ID
    name: string;      // display name chosen by creator
    members: number[]; // member numbers (does not include self)
}

export interface GroupBeepEntry {
    from: number;   // sender's member number; 0 means sent by self this session
    message: string;
    ts: number;
}

// In-session group message history (not persisted — groups definitions are)
const _groupHistory = new Map<string, GroupBeepEntry[]>();

// @members list is optional — old tags without it are still parsed (backward compat)
const GROUP_TAG_RE = /\n\[EBC Group "([^"]*)" #([a-z0-9]{6})(?:\s*@([\d,]+))?\]$/;

export function makeGroupId(): string {
    return Math.random().toString(36).slice(2, 8).padEnd(6, "0");
}

/** Encode a group routing tag appended to outgoing beeps.
 *  allMembers should include both the sender and all recipients so any
 *  receiver can reconstruct the full member list without having the group saved. */
export function encodeGroupTag(id: string, name: string, allMembers: number[]): string {
    const safe = name.replace(/"/g, "'").slice(0, 24);
    return `\n[EBC Group "${safe}" #${id} @${allMembers.join(",")}]`;
}

/** Returns null if the message contains no group tag.
 *  Otherwise returns the parsed group id/name, clean message body, and member list.
 *  members is empty when the tag was created by an older EBC version. */
export function extractGroupTag(raw: string): { id: string; name: string; body: string; members: number[] } | null {
    const m = GROUP_TAG_RE.exec(raw);
    if (!m) return null;
    const members = m[3] ? m[3].split(",").map(Number).filter(n => !isNaN(n) && n > 0) : [];
    return { name: m[1], id: m[2], body: raw.slice(0, m.index).trim(), members };
}

export function getGroups(): EBCGroup[] {
    try {
        const d = getSettings().groups;
        if (Array.isArray(d)) return d as EBCGroup[];
    } catch { /* ignore */ }
    return [];
}

export function saveGroups(groups: EBCGroup[]): void {
    getSettings().groups = groups;
    syncSettings();
}

export function addGroupBeepEntry(groupId: string, entry: GroupBeepEntry): void {
    let arr = _groupHistory.get(groupId);
    if (!arr) { arr = []; _groupHistory.set(groupId, arr); }
    arr.push(entry);
    if (arr.length > 200) arr.splice(0, arr.length - 200);
}

export function getGroupHistory(groupId: string): GroupBeepEntry[] {
    return _groupHistory.get(groupId) ?? [];
}
