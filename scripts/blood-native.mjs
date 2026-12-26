// Keep the benchmark's requested compiler settings and the native build in sync.
// The compiler can still disable LTO if the host has no compatible linker.
export function bloodNativeOptions(env = process.env, platform = process.platform) {
  const options = { BLOOD_CPU: env.BLOOD_CPU || 'generic' };
  if (platform === 'linux') {
    // Packed relocations would require GLIBC_ABI_DT_RELR, newer than our 2.35 baseline.
    options.BLOOD_NO_RELR = '1';
    options.BLOOD_LTO = env.BLOOD_LTO ?? 'full';
  }
  return options;
}
