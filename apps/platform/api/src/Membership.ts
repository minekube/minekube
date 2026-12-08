/**
 * Which network a key is in, as pure state: the `Directory`'s pointer per key, and a `Network`'s seat per key. The
 * Durable Objects keep these records and apply these functions in one call each; `Joins.ts` runs the steps between
 * them. See `docs/network.md`, "Ein Schlüssel, höchstens ein Netzwerk".
 */
import { Array, type Record } from "effect";
import { dual } from "effect/Function";

/** A network a key is to leave: the admission (`epoch`) it is to leave by. */
export interface Leaving {
  readonly network: string;
  readonly epoch: number;
}

/**
 * Where a key is (`pointer:<id>` in the `Directory`): the network it entered last and by which admission, its `epoch`,
 * which only grows, and the networks it is still to leave. Kept when the key is in no network, so the next admission's
 * epoch is larger.
 */
export interface Pointer {
  readonly network?: string;
  readonly epoch: number;
  readonly leaving: ReadonlyArray<Leaving>;
  /** The invite (its digest) the admission was asked with, used up once the network admitted it or it ends. */
  readonly invite?: string;
  /** The network admitted the key by `epoch`, and a waiting instance was sent there. */
  readonly admitted?: true;
}

/** The pointer of a key never seen. */
export const nowhere: Pointer = { epoch: 0, leaving: [] };

const names = (pointer: Pointer, network: string, epoch: number) => pointer.network === network && pointer.epoch === epoch;

/** The invite the pointer's admission was asked with, as a list of digests to delete. */
const inviteOf = (pointer: Pointer): ReadonlyArray<string> => (pointer.invite === undefined ? [] : [pointer.invite]);

/**
 * A new admission of the key into `network`: the commit point of every join. The network it was in, if another, goes on its leaving list; the invite of the admission it
 * replaces is used up, unless this one shows it again. `same` when it was in `network` already: the new admission
 * replaces the old one there.
 */
export const begin: {
  (network: string, invite: string | undefined): (before: Pointer) => Begun;
  (before: Pointer, network: string, invite: string | undefined): Begun;
} = dual(3, (before: Pointer, network: string, invite: string | undefined): Begun => {
  const epoch = before.epoch + 1;
  const same = before.network === network;
  const leaving = before.network === undefined || same ? before.leaving : [...before.leaving, { network: before.network, epoch: before.epoch }];
  const pointer: Pointer = { network, epoch, leaving, ...(invite === undefined ? {} : { invite }) };
  return { pointer, epoch, leaving, same, usedUp: Array.filter(inviteOf(before), (digest) => digest !== invite) };
});

/** A new admission (`begin`): the pointer, its epoch, the networks to leave, and the invites it used up. */
export interface Begun {
  readonly pointer: Pointer;
  readonly epoch: number;
  readonly leaving: ReadonlyArray<Leaving>;
  readonly same: boolean;
  readonly usedUp: ReadonlyArray<string>;
}

/** A pointer that changed, and the invites (digests) the change used up. */
export interface Changed {
  readonly pointer: Pointer;
  readonly usedUp: ReadonlyArray<string>;
}

/**
 * The admission `epoch` into `network` again, after `floor`, the latest one that network knows, which is larger: as
 * after the directory lost its records. `undefined` when the pointer names another admission by now.
 */
export const rebase: {
  (network: string, epoch: number, floor: number): (pointer: Pointer) => Pointer | undefined;
  (pointer: Pointer, network: string, epoch: number, floor: number): Pointer | undefined;
} = dual(4, (pointer: Pointer, network: string, epoch: number, floor: number): Pointer | undefined =>
  names(pointer, network, epoch) ? { ...pointer, epoch: Math.max(epoch, floor) + 1 } : undefined);

/**
 * The network admitted the key by `epoch`: the pointer says so, and the invite it was asked with is used up.
 * `undefined` when the pointer names another admission by now.
 */
export const admitted: {
  (network: string, epoch: number): (pointer: Pointer) => Changed | undefined;
  (pointer: Pointer, network: string, epoch: number): Changed | undefined;
} = dual(3, (pointer: Pointer, network: string, epoch: number): Changed | undefined => {
  if (!names(pointer, network, epoch)) return undefined;
  const { invite: _, ...rest } = pointer;
  return { pointer: { ...rest, admitted: true }, usedUp: inviteOf(pointer) };
});

/**
 * The key is out of `network` by `epoch`, which let it go or never admitted it: the network goes on its leaving list,
 * and the invite of that admission is used up. `undefined` when the pointer names another admission by now.
 */
export const drop: {
  (network: string, epoch: number): (pointer: Pointer) => Changed | undefined;
  (pointer: Pointer, network: string, epoch: number): Changed | undefined;
} = dual(3, (pointer: Pointer, network: string, epoch: number): Changed | undefined =>
  names(pointer, network, epoch) ? { pointer: { epoch, leaving: [...pointer.leaving, { network, epoch }] }, usedUp: inviteOf(pointer) } : undefined);

/**
 * Whether the directory may forget the key's pointer, as its network forgot the key it retired by `epoch` (a managed
 * instance's key whose token is spent and whose instance is gone, `Managed.forgettable`): only while the pointer is
 * still at that admission, in that network or let go from it, with nothing left to leave but that network by that
 * admission, which let the key go already (its `left:`, written as it retired the key), and no invite of its own. Any
 * later admission of the key keeps it.
 */
export const forgets: {
  (network: string, epoch: number): (pointer: Pointer) => boolean;
  (pointer: Pointer, network: string, epoch: number): boolean;
} = dual(3, (pointer: Pointer, network: string, epoch: number): boolean =>
  pointer.epoch === epoch &&
  (pointer.network === undefined || pointer.network === network) &&
  Array.every(pointer.leaving, (entry) => entry.network === network && entry.epoch === epoch) &&
  pointer.invite === undefined);

/**
 * What the directory answers a network that may forget the key it retired by `epoch` (`forgets`): `Forgotten` when it
 * forgets the pointer now, or knows no admission of the key from that one on (no pointer, or one from before, as after
 * it forgot that one), `Pending` while the pointer is at that admission but has more to do (another network to leave,
 * an invite), so the network asks again later, `Elsewhere` once a later admission moved it on.
 */
export type Forgetting = "Forgotten" | "Pending" | "Elsewhere";

/** `forgets`, for a pointer the directory may not have (`undefined`): what it answers (`Forgetting`). */
export const forgetting: {
  (network: string, epoch: number): (pointer: Pointer | undefined) => Forgetting;
  (pointer: Pointer | undefined, network: string, epoch: number): Forgetting;
} = dual(3, (pointer: Pointer | undefined, network: string, epoch: number): Forgetting => {
  if (pointer === undefined || pointer.epoch < epoch || forgets(pointer, network, epoch)) return "Forgotten";
  return pointer.epoch === epoch ? "Pending" : "Elsewhere";
});

/** `network` let the key go by `epoch`: off its leaving list. */
export const left: {
  (network: string, epoch: number): (pointer: Pointer) => Pointer;
  (pointer: Pointer, network: string, epoch: number): Pointer;
} = dual(3, (pointer: Pointer, network: string, epoch: number): Pointer => ({
  ...pointer,
  leaving: Array.filter(pointer.leaving, (entry) => entry.network !== network || entry.epoch !== epoch),
}));

/**
 * Whether a channel the Worker sends to the directory, by the admission it located the key with, waits there (for a
 * code, or for its network to admit it), rather than connecting again: only while the pointer names that admission,
 * and no network admitted the key by it yet.
 */
export const waits: {
  (located: number): (pointer: Pointer) => boolean;
  (pointer: Pointer, located: number): boolean;
} = dual(2, (pointer: Pointer, located: number) => pointer.epoch === located && !(pointer.network !== undefined && pointer.admitted === true));

/**
 * A key's membership of a network (`membership:<id>` in the `Network`), the record that makes it a member: the
 * admission it is by, the labels the invite or OIDC rule it joined by gave it, the `join` subject that let it in (`oidc:<rule id>`,
 * `servers:<network>`), so taking that role back takes the key out with it, and the digest of the invite it joined by.
 */
export interface Membership {
  readonly epoch: number;
  readonly labels: Record.ReadonlyRecord<string, string>;
  readonly rule?: string;
  readonly invite?: string;
  /** The managed instance the key was admitted as, if it enrolled for one: the key is bound to it. */
  readonly instance?: { readonly name: string; readonly generation: number };
}

/**
 * A key's seat in a network: its membership, if any, the latest admission the network let go, which never admits it
 * again, nor any older one, and the invite the membership it let go was by (`spent`), which never admits it again
 * either. Kept after the key is gone (`left:<id>`, as `Gone`), for an admission's late step.
 */
export interface Seat {
  readonly member?: Membership | undefined;
  readonly left: number;
  readonly spent?: string | undefined;
}

/** What a network keeps of a key it let go (`left:<id>`): the seat's `left` and `spent`. */
export interface Gone {
  readonly epoch: number;
  readonly invite?: string;
}

/** The seat of a key, by its membership and what the network kept of it once it let it go. */
export const seat = ({ member, gone }: { readonly member: Membership | undefined; readonly gone: Gone | undefined }): Seat => ({
  member,
  left: gone?.epoch ?? 0,
  spent: gone?.invite,
});

/** What the network keeps of a key it let go, by its seat. */
export const gone = (seat: Seat): Gone => ({ epoch: seat.left, ...(seat.spent === undefined ? {} : { invite: seat.spent }) });

/**
 * What a network answers an admission: admitted, that `join` is gone, an invite it let the key go by already
 * (`Spent`), or older than one it knows (`floor`).
 */
export type Admission =
  | { readonly _tag: "Admitted" }
  | { readonly _tag: "NoRule" }
  | { readonly _tag: "Spent" }
  | { readonly _tag: "Stale"; readonly floor: number }
  | { readonly _tag: "Fenced" };

/** The latest admission the network knows of the key: one after it is the least that may admit it. */
export const floor = (seat: Seat) => Math.max(seat.left, seat.member?.epoch ?? 0);

/** Whether the admission `epoch` may admit the key: newer than the network let go, and not older than its member's. */
export const admits: {
  (epoch: number): (seat: Seat) => boolean;
  (seat: Seat, epoch: number): boolean;
} = dual(2, (seat: Seat, epoch: number) => epoch > seat.left && (seat.member === undefined || seat.member.epoch <= epoch));

/**
 * A managed instance a key is to be admitted as (`Managed.place`): the key, the instance's name, the generation and
 * token (its digest) the key was enrolled with, the instance the key is bound to now (its membership's), and the
 * instance as the network has it now, `undefined` once it is deleted: its generation, the key bound to it and its
 * current token, if any.
 */
export interface Place {
  readonly id: string;
  readonly name: string;
  readonly generation: number;
  readonly token: string;
  readonly bound?: string | undefined;
  readonly now: { readonly generation: number; readonly member?: string | undefined; readonly token?: string | undefined } | undefined;
}

/**
 * Whether a key may be admitted as a managed instance: only for its current generation, and only as the key bound to
 * it, or, while none is, by its current token; and only while the key is bound to no other instance. So at most one
 * key holds a name and generation, a key holds at most one instance, and a key enrolled for an earlier generation,
 * or with a token the instance replaced, never gets in.
 */
export const fits = (place: Place) =>
  place.now !== undefined &&
  place.now.generation === place.generation &&
  (place.bound === undefined || place.bound === place.name) &&
  (place.now.member === undefined ? place.now.token === place.token : place.now.member === place.id);

/**
 * An admission of the key a network is asked for: its epoch, the invite it was asked with, whether the `join` it
 * was asked by is gone, and the managed instance it is to be, if it enrolled for one.
 */
export interface Asked {
  readonly epoch: number;
  readonly invite?: string | undefined;
  readonly ruleGone: boolean;
  readonly instance?: Place | undefined;
}

/**
 * What a network answers an admission of the key: `Fenced` when it is to be a managed instance it does not `fit`, or
 * when it is a managed instance's key and asks without its token (an invite, an OIDC rule, a code), so its membership
 * never loses the instance it is bound to; `Stale` for one it let go or older than its member's, `Spent` for the
 * invite of a membership it let go, unless the key is a member still (a server that restarts shows its invite again),
 * `NoRule` when the `join` that let it in is gone, else `Admitted`.
 */
export const admission: {
  (asked: Asked): (seat: Seat) => Admission;
  (seat: Seat, asked: Asked): Admission;
} = dual(2, (seat: Seat, { epoch, invite, ruleGone, instance }: Asked): Admission => {
  if (instance === undefined ? seat.member?.instance !== undefined : !fits(instance)) return { _tag: "Fenced" };
  if (!admits(seat, epoch)) return { _tag: "Stale", floor: floor(seat) };
  if (seat.member === undefined && invite !== undefined && invite === seat.spent) return { _tag: "Spent" };
  return ruleGone ? { _tag: "NoRule" } : { _tag: "Admitted" };
});

/**
 * The seat once the network let the key go by `epoch`: a member by it or an older one is out, and the invite it was
 * by spent.
 */
export const leave: {
  (epoch: number): (seat: Seat) => Seat;
  (seat: Seat, epoch: number): Seat;
} = dual(2, (seat: Seat, epoch: number): Seat => {
  const out = seat.member !== undefined && seat.member.epoch <= epoch;
  const spent = out ? seat.member?.invite ?? seat.spent : seat.spent;
  return { member: out ? undefined : seat.member, left: Math.max(seat.left, epoch), ...(spent === undefined ? {} : { spent }) };
});

/**
 * What a network answers a control channel, or a request as a member, by the admission the directory names: `member`
 * for a member by it or one before it that it replaces, `pending` while that admission is yet to admit it, `gone`
 * when the network let it go by that admission or knows a newer one.
 */
export const standing: {
  (epoch: number): (seat: Seat) => Standing;
  (seat: Seat, epoch: number): Standing;
} = dual(2, (seat: Seat, epoch: number): Standing => {
  if (seat.member !== undefined) return seat.member.epoch <= epoch ? "member" : "gone";
  return seat.left < epoch ? "pending" : "gone";
});

export type Standing = "member" | "pending" | "gone";

/** An invite as the `Directory` keeps it, by its token's digest. */
export interface Invite {
  readonly network: string;
  readonly expiresAt: number;
  readonly labels?: Record.ReadonlyRecord<string, string>;
  /**
   * The key that showed it: only that key may show it again, as a join that failed before its network admitted it is
   * asked again. Once a network admitted a key by it, or that admission ended, the invite is gone (`Pointer.invite`).
   */
  readonly usedBy?: string;
}

/** Whether the key `id` may join `network` with `invite` at `now`. */
export const usable: {
  (id: string, network: string, now: number): (invite: Invite | undefined) => boolean;
  (invite: Invite | undefined, id: string, network: string, now: number): boolean;
} = dual(4, (invite: Invite | undefined, id: string, network: string, now: number) =>
  invite !== undefined && invite.network === network && invite.expiresAt > now && (invite.usedBy === undefined || invite.usedBy === id));

/**
 * How a join of `network` treats where the key is, by its standing there if the pointer names it: a member asks
 * again (a server that restarts shows its used invite or a stale token), so a refusal leaves it as it is (`quiet`);
 * one the network let go but the pointer still names is first taken out (`release`), so nothing of that admission,
 * such as its invite, lets it in again.
 */
export const rejoin = (standing: Standing | undefined) => ({ quiet: standing === "member", release: standing === "gone" });

/**
 * The `Network` records that make a network taken, so no account takes it (`Network.establish`): its members, those it
 * let go, what they reported, its OIDC rules and role tuples, revisions and assignments, its managed instances, their volumes and the
 * hosts it granted, and an admin's mark (`used`).
 */
export const taken = ["membership:", "left:", "instance:", "oidc:", "revision:", "assignment:", "managed:", "volume:", "host:", "used"] as const;
