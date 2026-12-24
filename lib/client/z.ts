/**
 * Unified stacking scale for overlay surfaces.
 *
 * Components must reference these tokens instead of writing one-off numeric
 * z-index utilities, so new layers stay ordered and reviewable.
 */
export const Z_LAYERS = {
  popover: 65,
  modal: 60,
  viewer: 70,
  nestedDialog: 80,
} as const;
