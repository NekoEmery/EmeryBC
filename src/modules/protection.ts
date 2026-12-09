// What counts as untouchable, shared by everything that removes or unlocks.
//
// The safeword and the release/unlock tools each kept their own idea of a
// protected item. That is how BCTweaks best-friend padlocks came to be protected
// from the safeword but still stripped by "Release All Restraints": the fix went
// into one list and not the other. Anything both of them need lives here now.

/**
 * BCTweaks best-friend locks, which are not their own asset.
 *
 * BCTweaks reuses HighSecurityPadlock and marks its own locks by Property.Name,
 * so by asset alone a best-friend lock looks like any other high-security one.
 * These are the two names it sets, read from the addon's own source.
 */
const BCT_BEST_FRIEND_LOCKS = new Set([
    "Best Friend Padlock",
    "Best Friend Timer Padlock",
]);

export function isBestFriendLock(item: Item): boolean {
    try {
        const prop = item.Property as { LockedBy?: string; Name?: string } | undefined;
        return !!prop?.LockedBy && typeof prop.Name === "string" && BCT_BEST_FRIEND_LOCKS.has(prop.Name);
    } catch { return false; }
}

/** The appearance groups an item stops anyone reaching while it is worn. */
function groupsBlockedBy(item: Item): string[] {
    const out: string[] = [];
    try {
        const fromAsset = (item.Asset as unknown as { Block?: unknown }).Block;
        const fromState = (item.Property as { Block?: unknown } | undefined)?.Block;
        for (const list of [fromAsset, fromState]) {
            if (Array.isArray(list)) for (const g of list) if (typeof g === "string") out.push(g);
        }
    } catch { /* ignore */ }
    return out;
}

/**
 * Slots that are out of reach because something protected sits over them.
 *
 * A vibrator under an owner-locked chastity belt could still be removed, which
 * makes no sense: the belt is there precisely so nobody can get at it. Whatever
 * a protected item blocks inherits its protection.
 *
 * Takes the caller's own idea of "protected" so the safeword and the release
 * tools can keep their separate rules about exclusive padlocks while sharing
 * this part.
 */
export function coveredGroups(isProtected: (item: Item) => boolean): Set<string> {
    const covered = new Set<string>();
    try {
        for (const item of Player.Appearance ?? []) {
            if (!isProtected(item)) continue;
            for (const g of groupsBlockedBy(item)) covered.add(g);
        }
    } catch { /* ignore */ }
    return covered;
}
