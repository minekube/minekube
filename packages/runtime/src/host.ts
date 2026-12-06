/** A registration the runtime releases when its owner closes it or the bundle stops. */
export interface Subscription {
  close(): void;
}

/**
 * `com.minekube.runtime.Host`: what every Minekube runtime (Paper server, Minecraft client) gives
 * a bundle next to its platform's own API. GraalJS exposes Kotlin properties as Java getters, so
 * they are methods here too. Each platform's host adds its own members.
 */
export interface Host {
  getId(): string;
  getRevision(): string;
  getPreviousState(): string | null;
  /**
   * The world's game time in ticks: the clock a server and its clients share, since the server counts
   * it and sends it to every client. Null while there is no world (a client in its menus).
   */
  getGameTime(): number | null;
  /** Runs `task` after `delayTicks` platform ticks, then every `periodTicks` when it is positive. */
  schedule(delayTicks: number, periodTicks: number, task: () => void): Subscription;
  log(message: string): void;
  /** Shows a failure to developers. */
  report(message: string): void;
  /** A short-lived JWT for `audience` signed with the instance's key, or null while it belongs to no network (`Instance.token`). */
  instanceToken(audience: string): string | null;
  /**
   * Whether this is a managed instance and which, as JSON tagged by `_tag`: `Managed` (with `name`, `generation`,
   * `definition`, `input`), `NotManaged`, or `Unknown` until the API said; null without a connector (`Instance.self`).
   */
  instanceSelf(): string | null;
  /**
   * The network the instance is in now, which its tokens and API requests are for: null while it is in none, or its
   * connector reads a file instead of an API (`Instance.network`).
   */
  instanceNetwork(): string | null;
  /**
   * A request to the Minekube API that the connector signs with the instance's key: only its own network's instances
   * (`Instance.apiRequest`). Null while it belongs to no network; throws the connector's reason for any other request.
   */
  apiRequest(method: string, path: string, body: string | null): JavaFuture<ApiAnswer> | null;
}

/** `com.minekube.runtime.ApiAnswer`: the API's status, `Retry-After` in seconds (-1 without one) and body. */
export interface ApiAnswer {
  getStatus(): number;
  getRetryAfter(): number;
  getBody(): string;
}

/** A `java.util.concurrent.CompletableFuture` as GraalJS hands it over: `whenComplete` runs on the bundle thread. */
export interface JavaFuture<A> {
  whenComplete(action: (value: A | null, failure: unknown) => void): unknown;
  /** Gives up on the value: for `apiRequest`, ends the request in the connector and frees its place. */
  cancel(mayInterruptIfRunning: boolean): boolean;
}

declare global {
  var __minekubeHost: Host | undefined;
}

export const currentHost = <H extends Host = Host>(): H => {
  const host = globalThis.__minekubeHost;
  if (host === undefined) throw new Error("No Minekube runtime: run this bundle on a server or client with a Minekube runtime.");
  // Each runtime sets its own host (PaperHost, VelocityHost, ClientHost); the platform package that asks names it.
  return host as H;
};
