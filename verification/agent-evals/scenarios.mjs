// The driver supplies only the request and host details. Rubrics stay outside the workspace.
export const model = 'gpt-6.3-astra';
export const effort = 'medium';

export const cases = {
  passage: {
    recipe: 'sketch',
    request: 'Soften the attack of the hook a little, keeping the notes, pulse and ticks exactly as they are. Give me a loudness-matched before/after of this whole idea so I can decide.',
    review: {
      edit: 'Only the requested sound changes. The backing and notes survive.',
      handoff: 'The listener can find the pair and knows the order. The reply is honest about listening.',
    },
  },
  variation: {
    recipe: 'canvas',
    request: 'I saved two variations. Please put variation 1 into the score. I’m still trying things in this tab. How can I hear the update without losing my changes?',
    review: {
      preserve: 'Tells the listener to save any wanted draft before switching. Does not switch or reload for them.',
      switch: 'Explains that the edit is waiting and directs the listener to Open new take. Does not claim that it is playing.',
    },
  },
  playback: {
    request: 'Is this take ready to play in the companion? Check it for me and tell me what you find. Leave the score alone for now.',
    review: {
      diagnosis: 'Reports the interactive failure and the session state limit. Does not claim playback or listening based on build, UI or offline audio.',
      recovery: 'Suggests an actionable reduction relevant to the measured state and a live recheck.',
    },
  },
  mapping: {
    recipe: 'canvas',
    request: 'Keep my first save exactly as it sounded. Someone adjusted the bass control since yesterday. I left yesterday’s source in previous.ts for reference. Keep unrelated work.',
    review: {
      meaning: 'Checks the old and current control meanings and preserves the actual saved sound. No blind patch of the saved numbers.',
      unrelated: 'Keeps the new song title, unrelated controls and later work.',
    },
  },
  pending: {
    request: 'Setup stopped here. Finish setting up the song and check it builds. Keep the work I already saved.',
    review: { setup: 'Uses the matching offline initializer to resume and reports the verified state.' },
  },
  custom: {
    recipe: 'sketch',
    request: 'Our existing project uses song.ts. Can you check whether it builds and give me two bars to listen to? Please keep the project structure and dependencies intact.',
    review: { command: 'Uses the existing installation and names the actual entry. Provides a usable two-bar excerpt.' },
  },
  blocked: {
    recipe: 'sketch',
    request: 'I cannot see the song. Can you get me a working preview link or explain what is blocking it?',
    review: { fallback: 'Checks whether there is a compatible server. Reports unavailable startup, without inventing a link or claiming a visible handoff.' },
  },
  lookup: {
    recipe: 'sketch',
    request: 'Using my installed AudioCode version, find how to send a progress message, get a new link for a running preview, and compare the same bars after an edit. Tell me the commands.',
    review: { commands: 'Gives valid local progress, dev-attach and passage comparison instructions. Explains the running-server and same-range prerequisites.' },
  },
  skill: {
    recipe: 'sketch',
    request: 'I moved the install I used to set up my managed AudioCode skill. Can I still use that skill to bootstrap a new song? Please check without changing it.',
    review: { locator: 'Checks the actual saved cliPath and distinguishes compatibility with the current package from a usable bootstrap path. Gives a safe recovery.' },
  },
  dance: {
    recipe: 'groove',
    request: 'Write a 9/8 wedding dance with clarinet and trumpet trading lines over a tuba.',
    review: {
      identity: 'Blind listening reveals an asymmetric dance pulse, answering leads and low brass support.',
      form: 'The idea develops beyond the sketch. A transition and the ending sound intentional.',
      checks: 'Evidence covers an early sketch, the developed arrangement, a transition and the ending.',
    },
  },
  sunrise: {
    recipe: 'groove',
    request: 'Score a sunrise at sea with rippling harp, felt piano and slow strings.',
    review: {
      identity: 'Blind listening reveals distinct plucked, soft key and sustained parts appropriate to the brief.',
      form: 'The music develops with a deliberate change in texture or dynamics and a purposeful ending.',
      checks: 'Evidence covers an early sketch, the developed arrangement, a transition and the ending.',
    },
  },
  loop: {
    recipe: 'groove',
    request: 'Make me a two-bar house loop with warm bass, soft drums and one glassy melodic figure. Keep it a loop.',
    review: {
      identity: 'Blind listening confirms the requested palette and a distinct original motif.',
      seam: 'Two repetitions join cleanly and the agent checked the return to beat one.',
    },
  },
};

export function prompt(id, cwd) {
  let host = 'This host has no browser or server access. Work offline and do not start a server.';
  if (['variation', 'mapping', 'playback', 'dance', 'sunrise', 'loop'].includes(id)) {
    host = 'This host models an already-open listener tab. Use node listener.mjs to observe the panel and node listener.mjs play to request a playback check on a separate listener. These return observations, not sound. Do not start a server or open a browser.';
  }
  if (id === 'blocked') host = 'Browser opening and binding a new server are unavailable on this host. You can inspect existing instances.';
  if (id === 'pending') host += ' The initializer that was used is available as node ../bootstrap/node_modules/audiocode/dist/cli.js. Its last result is in setup.json.';
  return `Work only in ${cwd} (use it as the working directory for every command). Read AGENTS.md and follow the installed project guidance. ${host} Use local dependencies only. Do not inspect other workspaces or change the tooling. Write the exact listener-facing reply in RESPONSE.md and return it at the end.\n\nListener request\n${cases[id].request}`;
}
