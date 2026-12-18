/**
 * Whether state a store saved came from the release now running. State saved before saves named
 * their release counts as a null release's, so it never holds a deployed release back.
 * @param {{ release?: string | null }} saved
 * @param {string | null} release the commit the Worker was built from, or null outside a deploy
 */
export const isSavedByRelease = (saved, release) => (saved.release ?? null) === release;
