import { Array, Effect, Order, String } from "effect";
import type { ProtocolLayout, PayloadLayout } from "./protocol-layout";
import { CodegenFailed } from "./failure";

function renderPacket({ javaClass, fields }: typeof PayloadLayout.Type) {
  const name = Array.lastNonEmpty(String.split(javaClass, "."));
  const rustFields = Array.map(fields, ({ name, wireType }) => ({
    name: `r#${String.camelToSnake(name)}`,
    type: wireType === "varint" ? "i32" : wireType,
    isVarInt: wireType === "varint",
  }));
  const declarations = Array.map(rustFields, ({ name, type }) => `    pub ${name}: ${type},`);
  const writer = Array.map(rustFields, ({ name, isVarInt }) => isVarInt
    ? `        write_varint(self.${name}, output);`
    : `        output.extend(self.${name}.to_be_bytes());`);
  const reader = Array.map(rustFields, ({ name, type, isVarInt }) => isVarInt
    ? `            ${name}: read_varint(&mut input)?,`
    : `            ${name}: ${type}::from_be_bytes(take(&mut input)?),`);

  return `#[derive(Debug, PartialEq)]
pub struct ${name} {
${Array.join(declarations, "\n")}
}

impl ${name} {
    pub fn encode(&self, output: &mut Vec<u8>) {
${Array.join(writer, "\n")}
    }

    pub fn decode(mut input: &[u8]) -> Option<Self> {
        let packet = Self {
${Array.join(reader, "\n")}
        };
        input.is_empty().then_some(packet)
    }
}
`;
}

const wireHelpers = `fn take<const N: usize>(input: &mut &[u8]) -> Option<[u8; N]> {
    let (value, rest) = input.split_first_chunk::<N>()?;
    *input = rest;
    Some(*value)
}

fn write_varint(value: i32, output: &mut Vec<u8>) {
    let mut bits = value as u32;
    while bits >= 0x80 {
        output.push((bits as u8 & 0x7f) | 0x80);
        bits >>= 7;
    }
    output.push(bits as u8);
}

fn read_varint(input: &mut &[u8]) -> Option<i32> {
    let mut bits = 0u32;
    for shift in (0..32).step_by(7) {
        let [byte] = take(input)?;
        bits |= u32::from(byte & 0x7f) << shift;
        if byte & 0x80 == 0 {
            return Some(bits as i32);
        }
    }
    None
}
`;

function renderConstants(layout: typeof ProtocolLayout.Type) {
  const rows = Array.map(layout.packets, ({ phase, direction, name, id }) =>
    `    ("${phase}", "${direction}", "${name}", ${id}),`);
  return `pub const PROTOCOL_VERSION: i32 = ${layout.protocolVersion};
pub const PACKET_IDS: &[(&str, &str, &str, i32)] = &[
${Array.join(rows, "\n")}
];`;
}

const renderPackets = (layout: typeof ProtocolLayout.Type) => Array.join(Array.map(layout.payloads, renderPacket), "\n");

const byProtocolThenVersion = Order.combine(
  Order.mapInput(Order.Number, (layout: typeof ProtocolLayout.Type) => layout.protocolVersion),
  Order.mapInput((a: string, b: string) => String.localeCompare(a, b), (layout: typeof ProtocolLayout.Type) => layout.minecraftVersion),
);

export function renderRust(layout: typeof ProtocolLayout.Type) {
  return `// Generated from Mojang's Java ${layout.minecraftVersion} server and packet report.
${renderConstants(layout)}

${wireHelpers}
${renderPackets(layout)}`;
}

export const renderRustVersions = Effect.fn(function* (layouts: readonly (typeof ProtocolLayout.Type)[]) {
  const protocols = new Map<number, { versions: string[]; source: string }>();
  const sorted = Array.sort(layouts, byProtocolThenVersion);
  for (const layout of sorted) {
    const source = `${renderConstants(layout)}\n\n${renderPackets(layout)}`;
    const prior = protocols.get(layout.protocolVersion);
    if (prior === undefined) {
      protocols.set(layout.protocolVersion, { versions: [layout.minecraftVersion], source });
    } else if (prior.source === source) {
      prior.versions.push(layout.minecraftVersion);
    } else {
      return yield* CodegenFailed.make({
        message: `Minecraft ${Array.join(prior.versions, ", ")} and ${layout.minecraftVersion} share protocol ${layout.protocolVersion} but have different generated layouts`,
      });
    }
  }

  const modules = Array.map([...protocols], ([protocol, { versions, source }]) => {
    const body = Array.join(Array.map(String.split(String.trimEnd(source), "\n"), (line) => String.isEmpty(line) ? "" : `    ${line}`), "\n");
    return `/// Minecraft Java ${Array.join(versions, ", ")}.
pub mod v${protocol} {
    use super::{read_varint, take, write_varint};

${body}
}`;
  });
  const cases = Array.map([...protocols.keys()], (protocol) =>
    `        v${protocol}::PROTOCOL_VERSION => Some(v${protocol}::PACKET_IDS),`);
  return `// Generated from Mojang's Java servers and packet reports.
${wireHelpers}
${Array.join(modules, "\n\n")}

pub type PacketId = (&'static str, &'static str, &'static str, i32);

/// Returns the packet table for the protocol number from the Java handshake.
pub fn packet_ids(protocol: i32) -> Option<&'static [PacketId]> {
    match protocol {
${Array.join(cases, "\n")}
        _ => None,
    }
}
`;
});
