// Which game a notification asks the page to open, from its message or the page's address.

// A league's number or a minted ID, as `isRecordId` in `store-path.js` reads a game's, which a
// classic script can't import; a test keeps them the same.
const NOTIFIED_GAME_ID = /^(?:\d{1,12}|g_[0-9a-f]{12})$/;

function readGameIntent(message) {
  if (
    !NOTIFIED_GAME_ID.test(String(message?.game ?? "")) ||
    !Number.isInteger(message?.season) ||
    message.season < 1900 ||
    message.season > 2200
  )
    return null;
  return { game: String(message.game), season: message.season };
}

/** @param {string} href */
function readNotificationIntent(href) {
  const { searchParams } = new URL(href);
  return {
    isRequested: searchParams.has("game"),
    target: readGameIntent({
      game: searchParams.get("game"),
      season: Number(searchParams.get("season")),
    }),
  };
}
