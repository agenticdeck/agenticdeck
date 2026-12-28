/** Whether this is the desktop app in Steam Deck Gaming Mode, which has no system keychain of its own. */
export function inGamingMode(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean((window as unknown as { localCodeDesktop?: { gamescope?: boolean } }).localCodeDesktop?.gamescope);
}

/** For a saved login that can't be read because the system keychain isn't available. */
export function lockedLoginText(service: string, gamingMode: boolean): { label: string; detail: string } {
  return {
    label: gamingMode ? 'Locked in Gaming Mode' : 'Locked',
    detail: gamingMode
      ? `Your ${service} login is locked: AgenticDeck could not open the system keychain (KDE Wallet) in Gaming Mode. Nothing is lost, and it still works in Desktop Mode.`
      : `Your ${service} login is locked: the system keychain is not available in this session. Nothing is lost. Open the desktop app in your normal desktop session.`,
  };
}
