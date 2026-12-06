import { Array, Schema } from "effect";

export const phases = ["handshake", "status", "login", "configuration", "play"] as const;
export const directions = ["clientbound", "serverbound"] as const;

const Direction = Schema.Literals(directions);
const PacketName = Schema.String.check(Schema.isPattern(/^[a-z0-9_.-]+:[a-z0-9_./-]+$/));
const ProtocolNumber = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0x7fffffff }));

const PacketId = Schema.Struct({
  phase: Schema.Literals(phases),
  direction: Direction,
  name: PacketName,
  id: ProtocolNumber,
});

export const PayloadField = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[a-z][A-Za-z0-9]*$/)),
  wireType: Schema.Literals(["i64", "i32", "f32", "varint"]),
});

export const PayloadLayout = Schema.Struct({
  name: PacketName,
  direction: Direction,
  javaClass: Schema.String.check(Schema.isPattern(/^(?:[a-z][A-Za-z0-9]*\.)+[A-Z][A-Za-z0-9]*Packet$/)),
  fields: Schema.Array(PayloadField).check(
    Schema.isNonEmpty(),
    Schema.makeFilter((fields) =>
      new Set(Array.map(fields, (field) => field.name)).size === fields.length || "Duplicate payload field names"),
  ),
});

export const ProtocolLayout = Schema.Struct({
  minecraftVersion: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9._-]+$/)),
  protocolVersion: ProtocolNumber,
  packets: Schema.Array(PacketId).check(Schema.isNonEmpty()),
  payloads: Schema.Array(PayloadLayout),
}).check(Schema.makeFilter(({ packets, payloads }) => {
  const ids = new Set(Array.map(packets, ({ phase, direction, id }) => `${phase}/${direction}/${id}`));
  if (ids.size !== packets.length) return "Duplicate packet IDs in the same phase and direction";

  const registered = new Set(Array.map(packets, ({ direction, name }) => `${direction}/${name}`));
  for (const [index, { direction, name }] of payloads.entries()) {
    if (!registered.has(`${direction}/${name}`)) {
      return { path: ["payloads", index, "name"], issue: `Packet ${name} is not registered as ${direction}` };
    }
  }
}));

export const ProtocolLayoutJson = Schema.fromJsonString(ProtocolLayout, { space: 2 });
export const ProtocolLayoutsJson = Schema.fromJsonString(Schema.Array(ProtocolLayout), { space: 2 });
