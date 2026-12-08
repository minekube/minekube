/**
 * What the lobby knows of the Worker: its logical id, which the Worker is declared with (`index.ts`) and a server's
 * bundle reaches it by (`Minekube.ServerToken`). The Worker's own module is Alchemy and Cloudflare code, which a bundle
 * for a server's JS cannot carry, so the lobby imports this and never that.
 */
export const friendsWorker = { LogicalId: "Worker" } as const;
