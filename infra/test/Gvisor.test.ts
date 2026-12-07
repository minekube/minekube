/** The containerd drop-in of gVisor: a TOML file k0s merges into containerd's CRI config. */
import { expect, test } from "bun:test";
import * as Gvisor from "../src/Gvisor.ts";

test("the drop-in parses as containerd's version 2 config and names the shim of the RuntimeClass's handler", () => {
  const config = Bun.TOML.parse(Gvisor.dropIn);
  expect(config).toEqual({
    version: 2,
    plugins: { "io.containerd.grpc.v1.cri": { containerd: { runtimes: { [Gvisor.handler]: { runtime_type: "io.containerd.runsc.v1" } } } } },
  });
});
