/**
 * Who calls the Worker: a server of the network, proven by its instance token (`ServerToken` in the bundle). The
 * Worker's trust in the network's servers is a binding (`Minekube.TrustServers`, in `index.ts`): the issuer and the
 * audience come from the stack, never from the token, and what the token proves is which server of the network calls,
 * now (`verifier` in `@minekube/alchemy`). This is only how a WebSocket offers it.
 */
import { type ServerVerifier, Unauthorized } from "@minekube/alchemy";
import { Array, Effect, String } from "effect";

/** The second WebSocket protocol a server offers is its token; the first, `friends`, is the one the Worker answers. */
export const protocol = "friends";

/** The token a WebSocket request offers in `Sec-WebSocket-Protocol`: `friends, <token>`. */
export const tokenOf = (offered: string | null) => {
  const [first, token] = Array.map(String.split(offered ?? "", ","), String.trim);
  return first === protocol && token !== undefined ? token : "";
};

/** The server `token` proves, or why it proves none. */
export const verify = <R>(token: string, servers: ServerVerifier<R>) =>
  token === ""
    ? Effect.fail(Unauthorized.make({ reason: "no token: connect with the instance token as the WebSocket's second protocol" }))
    : servers.verify(token);
