/** How to (re)start the engine: from the Mac app's Help menu, or with ./run.sh in a browser. */
export function engineStartHint(): string {
  return typeof window !== 'undefined' && window.overtoneDesktop
    ? 'Check that the Overtone drive is connected, then choose Help ▸ Restart Engine.'
    : 'Start it with ./run.sh.';
}
