// What a page does on coming back or pulling to refresh, once the store's own catch-up is under
// way: a page whose load failed loads its season again after the store's update is in, so it draws
// that rather than what the store held. Otherwise what changed while it was away comes in one
// redraw, with the store's latest.

/**
 * @param {{
 *   readStore: () => { catchUp: (awayMs: number) => void, afterHandOver: (callback: () => unknown) => void },
 *   hasProblem: () => boolean,
 *   loadSeason: () => Promise<void>,
 *   showNewData: () => void,
 *   isRedrawHeld?: () => boolean,
 * }} options `isRedrawHeld` is true while a drawing would disturb the viewer, as the MLB's
 *   ranking being dragged does
 * @returns {(awayMs: number) => void}
 */
export function createSeasonCatchUp({
  readStore,
  hasProblem,
  loadSeason,
  showNewData,
  isRedrawHeld = () => false,
}) {
  function reloadSeason() {
    readStore().afterHandOver(async () => {
      await loadSeason();
      showNewData();
    });
  }

  function redrawNewData() {
    readStore().afterHandOver(() => {
      if (!isRedrawHeld()) showNewData();
    });
  }

  return function catchUp(awayMs) {
    readStore().catchUp(awayMs);
    if (hasProblem()) reloadSeason();
    else redrawNewData();
  };
}
