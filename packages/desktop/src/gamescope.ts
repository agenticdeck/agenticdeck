/** Whether the app's window is managed by gamescope (Steam Deck Gaming Mode), not by a normal desktop. */
export function isGamescope(env: NodeJS.ProcessEnv): boolean {
  return env.XDG_CURRENT_DESKTOP?.toLowerCase() === 'gamescope' || Boolean(env.GAMESCOPE_WAYLAND_DISPLAY);
}
