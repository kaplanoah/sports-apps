// Opens a connection to each server a game's clips play from as soon as its Highlights show, with
// the HTML standard's preconnect, so a tap's video waits on no address lookup or secure handshake.

/** @type {Map<string, HTMLLinkElement>} */
const links = new Map();

/**
 * Each server the videos come from, once.
 * @param {string[]} videos
 */
export function listVideoServers(videos) {
  return [...new Set(videos.map((video) => new URL(video).origin))];
}

/**
 * A browser closes a connection nothing used after a few seconds, so each game's Highlights put
 * its servers' links in afresh, since a link connects only as it goes in.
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
