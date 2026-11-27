/** Scroll anchoring: follow the stream only while the reader is at the bottom; never yank them back after they scroll up. */
export interface ScrollMetrics {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
}
export interface StickState {
  stick: boolean;
  lastTop: number;
}
export const NEAR_BOTTOM_PX = 80;

export function distanceFromBottom(m: ScrollMetrics): number {
  return m.scrollHeight - m.scrollTop - m.clientHeight;
}

/** Called on every scroll event. Moving UP by a few px releases the anchor; getting back near the bottom re-engages it. */
export function updateStick(prev: StickState, m: ScrollMetrics, threshold = NEAR_BOTTOM_PX): StickState {
  const near = distanceFromBottom(m) < threshold;
  if (near) return { stick: true, lastTop: m.scrollTop };
  const movedUp = m.scrollTop < prev.lastTop - 4;
  return { stick: movedUp ? false : prev.stick, lastTop: m.scrollTop };
}

/** Show the "jump to latest" pill when the reader is meaningfully above the end of a growing/long thread. */
export function showJumpPill(m: ScrollMetrics, stick: boolean, threshold = 240): boolean {
  return !stick && distanceFromBottom(m) > threshold;
}
