# Games web tools

This local Vite app hosts the Effect UI replay prototype. [Minekube Website](https://github.com/minekube/website) remains the public entry point and dashboard for Connect. A Games surface can be integrated there when it is ready.

## Match replay

Run `bun run dev` from the monorepo and choose **Open a match recording** on the home page (`/?view=replay`). Open a JSON file exported from the [Paper demo](../games-demo/README.md#eine-runde-als-regelspur-aufnehmen). Playback uses the recorded event intervals. Pause, step, or scrub to inspect the event, resulting game state, planned actions, and Paper acknowledgements.

The viewer reads files locally and makes no game-server requests. It displays the rule trace; recreating the Minecraft world requires a separate world recording.
