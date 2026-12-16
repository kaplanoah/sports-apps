/**
 * A computed color that draws nothing: transparent, or a color whose alpha is 0, written
 * `rgba(..., 0)` or, for a color() or color-mix() value, `... / 0)`. Passed to the page as a
 * pattern's source, since a function run there can't import.
 */
export const CLEAR_COLOR = String.raw`^transparent$|^rgba\(.*,\s*0\)$|\/\s*0\)$`;
