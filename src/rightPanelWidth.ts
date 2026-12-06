/** Width the right workspace column opens at before the user has dragged it. */
export const rightPanelWideDefault = 560;
/** Below this viewport width a 560px column leaves the conversation too narrow (1272px: ~388px). */
export const rightPanelCompactViewport = 1440;

/** clamp(360px, 32vw, 560px) on laptop-sized viewports, 560px on wide ones. */
export function defaultRightPanelWidth(viewportWidth: number): number {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0 || viewportWidth >= rightPanelCompactViewport) return rightPanelWideDefault;
  return Math.round(Math.min(rightPanelWideDefault, Math.max(360, viewportWidth * 0.32)));
}
