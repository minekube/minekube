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
 * admission it is by, the labels the invite or trust rule it joined by gave it, and that rule's key, so removing the
 * rule takes the key out with it.
 */
export interface Membership {
  readonly epoch: number;
  readonly labels: Record.ReadonlyRecord<string, string>;
  readonly rule?: string;
}

/**
 * A key's seat in a network: its membership, if any, and the latest admission the network let go (`left:<id>`), which
 * never admits it again, nor any older one. Kept after the key is gone, for an admission's late step.
 */
export interface Seat {
  readonly member?: Membership | undefined;
  readonly left: number;
}

/** The latest admission the network knows of the key: one after it is the least that may admit it. */
export const floor = (seat: Seat) => Math.max(seat.left, seat.member?.epoch ?? 0);

/** Whether the admission `epoch` may admit the key: newer than the network let go, and not older than its member's. */
export const admits: {
  (epoch: number): (seat: Seat) => boolean;
  (seat: Seat, epoch: number): boolean;
} = dual(2, (seat: Seat, epoch: number) => epoch > seat.left && (seat.member === undefined || seat.member.epoch <= epoch));

/** The seat once the network let the key go by `epoch`: a member by it or an older one is out. */
export const leave: {
  (epoch: number): (seat: Seat) => Seat;
  (seat: Seat, epoch: number): Seat;
} = dual(2, (seat: Seat, epoch: number): Seat => ({
  member: seat.member !== undefined && seat.member.epoch <= epoch ? undefined : seat.member,
  left: Math.max(seat.left, epoch),
}));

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
