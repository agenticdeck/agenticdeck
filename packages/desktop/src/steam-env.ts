/**
 * Removes what Steam adds to the environment of the apps it starts (Gaming Mode, Big Picture) and that
 * breaks this app or the programs it runs. Everything else Steam sets is kept.
 */
export function cleanSteamEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): void {
  if (platform !== 'linux') return;
  // Steam's input method types every on-screen key a second time and opens the keyboard on each text click
  for (const name of ['GTK_IM_MODULE', 'QT_IM_MODULE']) {
    if (env[name]?.toLowerCase() === 'steam') delete env[name];
  }
  // This Vulkan layer is for game windows; llama-server aborts in it (vkroots "Assertion `obj' failed")
  delete env.ENABLE_GAMESCOPE_WSI;
  // The overlay library is of no use to child programs and fills their output with ld.so errors
  if (env.LD_PRELOAD?.includes('gameoverlayrenderer.so')) {
    const kept = env.LD_PRELOAD.split(/[:\s]+/).filter((lib) => lib && !lib.endsWith('/gameoverlayrenderer.so'));
    if (kept.length > 0) env.LD_PRELOAD = kept.join(':');
    else delete env.LD_PRELOAD;
  }
}

// On import, which has to come before GTK starts and before any child process
cleanSteamEnv(process.env);
