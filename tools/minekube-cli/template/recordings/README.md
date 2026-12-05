Copy recordings from the dev servers here. `bun test` replays each through the current rules:

- a game's, from the server's `plugins/MinekubeGames/recordings/<game>/`, as `recordings/*.ndjson`;
- the network's, from the proxy's `plugins/minekube-network/recordings/<bundle>/`, as `recordings/network/*.ndjson`.
