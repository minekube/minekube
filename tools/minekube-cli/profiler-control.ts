/**
 * What a dev server needs for the daemon of its slot to profile it (`mk profile`): a port on 127.0.0.1 and a token for
 * the runtime's profiler endpoint (`Control` in runtime-core): the port and the path of the token's file in the server's environment, and the
 * ring recording from its start when the project asks for it. A new token for each start, in `control-token` in the
 * slot's `profiles` directory (mode 600), where the daemon reads it for each request: only this user's processes
 * hold it, and the server's own, which got it by environment.
 */
import { devAddresses, devDirectoriesIn } from "@minekube/vite/DevSlot";
import { Effect, FileSystem, Path } from "effect";
import { SecureRandom } from "effect/crypto";
import { Base64Url } from "effect/encoding";
import { home } from "./installation.ts";
import { writeSecret } from "./operator.ts";

/** The file with the token of the slot's dev server, in `profilesDirectory`. */
export const controlTokenFile = (profilesDirectory: string) => `${profilesDirectory}/control-token`;

/**
 * The environment that gives a dev server its profiler endpoint, and with `ring` its recording from the start
 * (`profile.ring`, `mk server --profile`); both empty otherwise, so none comes through from mk's own environment.
 */
export const controlEnvironment = Effect.fn("controlEnvironment")(function* ({ ring }: { readonly ring: boolean }) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const addresses = yield* devAddresses;
  const { profiles } = yield* Effect.flatMap(home, devDirectoriesIn);
  const random = yield* SecureRandom.SecureRandom;
  const bytes = yield* random.randomBytes(32);
  const token = Base64Url.encode(bytes);
  yield* fs.makeDirectory(path.resolve(profiles), { recursive: true });
  yield* writeSecret(controlTokenFile(profiles), token);
  // The file's path, not the token: an environment shows in `ps` and in a crash report, as the login token's does not.
  return { MINEKUBE_CONTROL_PORT: `${addresses.control}`, MINEKUBE_CONTROL_TOKEN_FILE: path.resolve(controlTokenFile(profiles)), MINEKUBE_PROFILE: ring ? "ring" : "" };
});
