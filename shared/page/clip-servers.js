// Opens a connection to each server a game's clips play from while its Highlights show, with the
// HTML standard's preconnect, so a tap's video waits on no address lookup or secure handshake.

/** @type {Map<string, HTMLLinkElement>} */
const links = new Map();

/**
 * A video's server, or null for an address a league's feed got wrong. It catches what
 * `URL.canParse` would test, which iOS 16 lacks.
 * @param {string} video
 */
function readServer(video) {
  try {
    return new URL(video).origin;
  } catch {
    return null;
  }
}

/**
 * Each server the videos come from, once.
 * @param {string[]} videos
 */
export function listVideoServers(videos) {
  return [...new Set(videos.map(readServer).filter((server) => server !== null))];
}

/**
 * A browser closes a connection nothing used after a few seconds, so each time the Highlights show
 * their servers' links go in afresh, since a link connects only as it goes in.
 * @param {string[]} videos
 */
export function preconnectVideoServers(videos) {
  for (const server of listVideoServers(videos)) {
    links.get(server)?.remove();
    const link = document.createElement("link");
    link.rel = "preconnect";
    link.href = server;
    document.head.append(link);
    links.set(server, link);
  }
}
