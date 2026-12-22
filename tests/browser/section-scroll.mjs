// How far down each of a sheet's sections is scrolled, for tests that a sheet opened again starts
// each at its top.

/**
 * Scrolls each of a sheet's sections down as far as it goes, and says how far each went.
 * @param {import("@playwright/test").Locator} sheet
 */
export const scrollSectionsDown = (sheet) =>
  sheet.locator(".sheet-section").evaluateAll((sections) =>
    sections.map((section) => {
      section.scrollTop = section.scrollHeight;
      return section.scrollTop;
    }),
  );

/**
 * How far down each of a sheet's sections is scrolled.
 * @param {import("@playwright/test").Locator} sheet
 */
export const readSectionScrolls = (sheet) =>
  sheet
    .locator(".sheet-section")
    .evaluateAll((sections) => sections.map((section) => section.scrollTop));
