import { BunRuntime, BunServices } from "@effect/platform-bun";
import { makeContractCommand } from "@minekube/cli/contract";
import { Effect } from "effect";
import { Command } from "effect/cli";
import { fileURLToPath } from "node:url";

const command = makeContractCommand({
  target: fileURLToPath(new URL("./paper/build/openapi.json", import.meta.url)),
  output: fileURLToPath(new URL("./src/generated-contract.ts", import.meta.url)),
});

Command.run(command, { version: "0.1.0" }).pipe(
  Effect.provide(BunServices.layer),
  BunRuntime.runMain,
);
