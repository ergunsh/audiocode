// Shared by the dev server and Companion's browser-side state validator.
export const playbackProfiles = Object.freeze({
  interactive: "interactive-audition-v3",
  offline: "offline-master-v1",
} as const);

export type PlaybackMode = keyof typeof playbackProfiles;
export type PlaybackProfile = typeof playbackProfiles[PlaybackMode];
