import { isSameJson } from "./compare.js";
import { readEasternDay } from "./days.js";
import { CURRENT_SEASON_PATH } from "./store-path.js";
import { isEarlierSeason } from "./title-year.js";

// Reads a league's season from the store, which says which season is current, so a page never goes
// by its own clock, and pushes each change to the season's record. A page following the current
// season moves on to the next one when the store does, and a page that loads again on a past season
// stays on it. Each load or pick selects its season before reading; obsolete answers cannot
// change the selection or report a failure. A failed selection restores the season shown.
// A page reads a record in the version it knows, or one saved before records had a version, and
// reloads once the newer release that saved one is out.

/** @typedef {{ year: number | null, kind: "loading" | "shown" | "loaded" | "unread" }} SeasonSelection */
/** @typedef {"pick" | "current" | "past"} SelectionIntent */

const STATUS_PATH = "live/status";

/** @param {number} year */
const nameSeasonPath = (year) => `seasons/${year}`;

/**
 * Whether a page reads a season's record: one saved before records had a version, or one in the
 * version the page knows.
 * @param {any} season
 * @param {number} version
 */
export const isReadableSeason = (season, version) =>
  season?.version === undefined || season.version === version;

/**
 * @typedef {object} SeasonReaderOptions
 * @property {() => number | null} [readPick] the app's choice captured before pending reads, used
 *   as a fallback for failed selections and reloads during a viewer's pick when no season is
 *   known. This can keep a restored past season before the first record loads
 * @property {any} store the page's store, from `createWorkerStore`
 * @property {number} version the version of the season's record the page reads
 * @property {(year: number, season: any) => void} keepSeason takes each answer for the shown
 *   season's record, null when it has none
 * @property {() => void} showChange redraws for an answer that comes after the season has loaded
 * @property {(status: any) => void} showStatus takes the store's status of its last update
 * @property {() => void} showUnreadable says a record came in a version the page doesn't read, as
 *   a newer release's Worker saves it, so the page reloads once that release is out
 * @property {() => void} showLoadFailure reports a failed selection after its choice is restored
 * @property {(year: number) => void} [noteCurrentYear] hears that the store names a new current
 *   season, once a page following the current one has moved on to it, and whether or not it has
 */

/** @param {SeasonReaderOptions} options */
export function createSeasonReader({
  store,
  readPick = () => null,
  version,
  keepSeason,
  showChange,
  showStatus,
  showUnreadable,
  showLoadFailure,
  noteCurrentYear = () => {},
}) {
  /** @type {number | null} */
  let currentYear = null;
  // The season whose record the page shows, and the one it last asked for, which differ while a
  // record is on its way, or, before any has loaded, after a load's read failed.
  /** @type {number | null} */
  let shownYear = null;
  /** @type {number | null} */
  let askedYear = null;
  // The past season the page last loaded on, null when it loaded the current one.
  /** @type {number | null} */
  let loadedPastYear = null;
  // Whether the page follows the current season, set when a load or pick of it succeeds, so a
  // failed advance leaves the page following the current season rather than the one it still shows.
  let isFollowingCurrentSeason = false;
  // The record as the store last answered, whether or not the page reads it.
  /** @type {any} */
  let lastRecord = null;
  // The shown season's latest record while another's is on its way, kept for a read that fails.
  /** @type {any} */
  let heldRecord = null;
  let unwatchSeason = () => {};
  let isFollowing = false;
  let selectionRevision = 0;
  /** @type {SelectionIntent | null} */
  let pendingIntent = null;
  /** @type {number | null} */
  let pickBefore = null;
  /** @type {Set<(selection: SeasonSelection) => void>} */
  const selectionWatchers = new Set();

  /** @param {SeasonSelection["kind"]} kind */
  function publishSelection(kind) {
    if (kind !== "loading") pendingIntent = null;
    if (kind === "loading" && askedYear === null) return;
    const year = kind === "unread" ? (askedYear ?? pickBefore) : askedYear;
    for (const watcher of selectionWatchers) watcher({ year, kind });
  }

  /**
   * @param {number | null} year
   * @param {SelectionIntent} intent
   */
  function startSelection(year, intent) {
    if (pendingIntent === null) pickBefore = readPick();
    pendingIntent = intent;
    const revision = ++selectionRevision;
    askedYear = year;
    publishSelection("loading");
    return revision;
  }

  function restoreSelection() {
    stayOnShownYear();
    publishSelection("unread");
    showLoadFailure();
  }

  /**
   * @template T
   * @param {number} revision
   * @param {() => Promise<T>} read
   * @returns {Promise<{ value: T } | null>}
   */
  async function readSelection(revision, read) {
    try {
      const value = await read();
      return revision === selectionRevision ? { value } : null;
    } catch (error) {
      if (revision !== selectionRevision) return null;
      restoreSelection();
      throw error;
    }
  }

  /** @param {string} path */
  async function readDoc(path) {
    const snapshot = await store.doc(path).get();
    return snapshot.exists ? snapshot.data() : null;
  }

  // A store that hasn't said which season is current has the calendar's, since a league's season
  // is current from its first day at the latest, once it has a record for it, which is then already
  // read, and otherwise the season before.
  /** @returns {Promise<{ year: number, record?: any }>} */
  async function readUnsaidSeason() {
    const { year } = readEasternDay(Date.now());
    const record = await readDoc(nameSeasonPath(year));
    return record ? { year, record } : { year: year - 1 };
  }

  /** @returns {Promise<{ year: number, record?: any }>} */
  async function readCurrentSeason() {
    const current = await readDoc(CURRENT_SEASON_PATH);
    return current ? { year: current.season } : readUnsaidSeason();
  }

  /** @param {any} season */
  function isReadable(season) {
    if (isReadableSeason(season, version)) return true;
    showUnreadable();
    return false;
  }

  /**
   * @param {number} year
   * @param {any} record
   */
  function showRecord(year, record) {
    if (isSameJson(record, lastRecord)) return;
    lastRecord = record;
    if (!isReadable(record)) return;
    keepSeason(year, record);
    showChange();
  }

  // The record is read once, which answers at once, and then watched. Once it has loaded, a record
  // that answers it doesn't exist is a gap, as when the store restarts for a deploy, and the page
  // keeps what it shows.
  /** @param {number} year */
  function watchSeason(year) {
    unwatchSeason();
    unwatchSeason = store.doc(nameSeasonPath(year)).onSnapshot(
      (/** @type {any} */ snapshot) => {
        if (year !== shownYear || !snapshot.exists) return;
        if (askedYear === year) showRecord(year, snapshot.data());
        else heldRecord = snapshot.data();
      },
      () => {},
    );
  }

  // A season that can't be read leaves the page on the season it shows, with any change to it that
  // came while the read was out. A page that shows none yet still asks for the past season it loads
  // on, or else the current one, so it moves on when the store does.
  function stayOnShownYear() {
    askedYear = shownYear ?? loadedPastYear ?? currentYear;
    const record = heldRecord;
    heldRecord = null;
    if (shownYear !== null && record !== null) showRecord(shownYear, record);
  }

  /**
   * @param {number} year
   * @param {number} revision
   * @param {"shown" | "loaded"} kind
   * @param {any} [readRecord]
   */
  async function readSelectedYear(year, revision, kind, readRecord) {
    const answer = await readSelection(
      revision,
      async () => readRecord ?? readDoc(nameSeasonPath(year)),
    );
    if (!answer) return false;
    const season = answer.value;
    shownYear = year;
    isFollowingCurrentSeason = pendingIntent === "current" || year === currentYear;
    heldRecord = null;
    lastRecord = season;
    keepSeason(year, isReadable(season) ? season : null);
    publishSelection(kind);
    watchSeason(year);
    return true;
  }

  /** @param {number} year */
  const showYear = (year) => readSelectedYear(year, startSelection(year, "pick"), "shown");

  /** @param {number} year */
  async function moveOnToYear(year) {
    const wasFollowingCurrent =
      askedYear === currentYear || (isFollowingCurrentSeason && pendingIntent === null);
    currentYear = year;
    try {
      if (!wasFollowingCurrent) return;
      if (await readSelectedYear(year, startSelection(year, "current"), "loaded")) showChange();
    } finally {
      noteCurrentYear(year);
    }
  }

  function followStore() {
    if (isFollowing) return;
    isFollowing = true;
    store.doc(CURRENT_SEASON_PATH).onSnapshot(
      (/** @type {any} */ snapshot) => {
        const year = snapshot.exists ? snapshot.data().season : null;
        if (year !== null && year !== currentYear) moveOnToYear(year).catch(() => {});
      },
      () => {},
    );
    store.doc(STATUS_PATH).onSnapshot(
      (/** @type {any} */ snapshot) => showStatus(snapshot.exists ? snapshot.data() : null),
      () => {},
    );
  }

  // A load that failed is tried again by loading again, since the store may since have answered
  // or moved on to a new season. A load on a past season asks for it before its first read, so a
  // store that names a new current season while that read is out leaves the page on it.
  /** @param {number | null} pastYear */
  async function loadSeason(pastYear) {
    loadedPastYear = pastYear;
    const revision = startSelection(
      pastYear ?? currentYear,
      pastYear === null ? "current" : "past",
    );
    try {
      const answer = await readSelection(revision, readCurrentSeason);
      if (!answer) return;
      const current = answer.value;
      currentYear = current.year;
      const year = pastYear ?? current.year;
      askedYear = year;
      publishSelection("loading");
      await readSelectedYear(
        year,
        revision,
        "loaded",
        year === current.year ? current.record : undefined,
      );
    } finally {
      followStore();
    }
  }

  /**
   * @param {number | null} lastShownYear
   * @param {number | null} lastCurrentYear
   */
  function readReloadYear(lastShownYear, lastCurrentYear) {
    if (pendingIntent === "current") return null;
    if (pendingIntent === "past") return loadedPastYear;
    if (pendingIntent === null && isFollowingCurrentSeason) return null;
    const previousYear = pendingIntent === "pick" ? pickBefore : lastShownYear;
    const year = shownYear ?? loadedPastYear ?? previousYear;
    return isEarlierSeason(year, currentYear ?? lastCurrentYear) ? year : null;
  }

  return {
    /**
     * Loads the past season the page shows, which a reload stays on, or else the season the store
     * says is current, and then follows the store.
     * @param {number | null} [pastYear]
     */
    loadSeason: (pastYear = null) => loadSeason(pastYear),
    /**
     * A current load or advance reloads current, and a pending past load reloads its past year.
     * During a viewer's pick, the shown year or prior past-load target wins; otherwise it uses the
     * choice captured before pending reads, which can keep a restored past season. With nothing
     * pending, a page following the current season reloads it; otherwise the app's last showing
     * supplies the fallback. A pending pick never supplies its year.
     * @param {number | null} lastShownYear
     * @param {number | null} lastCurrentYear
     */
    reloadSeason: (lastShownYear, lastCurrentYear) =>
      loadSeason(readReloadYear(lastShownYear, lastCurrentYear)),
    /** @param {number} year */
    showYear: (year) => showYear(year),
    /** @param {(selection: SeasonSelection) => void} watcher */
    watchSelection: (watcher) => {
      selectionWatchers.add(watcher);
      return () => selectionWatchers.delete(watcher);
    },
    /** The season the store says is current, or null before it has said. */
    readCurrentYear: () => currentYear,
    /** The season whose record the page shows, or null before one has loaded. */
    readShownYear: () => shownYear,
  };
}

/**
 * Keeps the app's selection in step with the reader, including a reload taking over a pick.
 * @param {{
 *   reader: ReturnType<typeof createSeasonReader>,
 *   keepPick: (year: number | null) => void,
 * }} options
 * @returns {(year: number) => Promise<void>}
 */
export function createSeasonPicks({ reader, keepPick }) {
  reader.watchSelection(({ year }) => keepPick(year));
  return async (year) => {
    try {
      await reader.showYear(year);
    } catch {
      /* the reader has published the failure and restored its selection */
    }
  };
}
