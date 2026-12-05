import { Effect } from "effect";
import type { ProtocolLayout, PayloadLayout } from "./protocol-layout";
import { CodegenFailed } from "./failure";

function renderPacket({ javaClass, fields }: typeof PayloadLayout.Type) {
  const name = javaClass.split(".").at(-1) ?? javaClass;
  const rustFields = fields.map(({ name, wireType }) => ({
    name: `r#${name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)}`,
    type: wireType === "varint" ? "i32" : wireType,
    isVarInt: wireType === "varint",
  }));
  const declarations = rustFields.map(({ name, type }) => `    pub ${name}: ${type},`);
  const writer = rustFields.map(({ name, isVarInt }) => isVarInt
    ? `        write_varint(self.${name}, output);`
    : `        output.extend(self.${name}.to_be_bytes());`);
  const reader = rustFields.map(({ name, type, isVarInt }) => isVarInt
    ? `            ${name}: read_varint(&mut input)?,`
    : `            ${name}: ${type}::from_be_bytes(take(&mut input)?),`);

  return `#[derive(Debug, PartialEq)]
pub struct ${name} {
${declarations.join("\n")}
}

impl ${name} {
    pub fn encode(&self, output: &mut Vec<u8>) {
${writer.join("\n")}
    }

    pub fn decode(mut input: &[u8]) -> Option<Self> {
        let packet = Self {
${reader.join("\n")}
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
  const rows = layout.packets.map(({ phase, direction, name, id }) =>
    `    ("${phase}", "${direction}", "${name}", ${id}),`);
  return `pub const PROTOCOL_VERSION: i32 = ${layout.protocolVersion};
pub const PACKET_IDS: &[(&str, &str, &str, i32)] = &[
${rows.join("\n")}
];`;
}

export function renderRust(layout: typeof ProtocolLayout.Type) {
  return `// Generated from Mojang's Java ${layout.minecraftVersion} server and packet report.
${renderConstants(layout)}

${wireHelpers}
${layout.payloads.map(renderPacket).join("\n")}`;
}

export const renderRustVersions = Effect.fn(function* (layouts: readonly (typeof ProtocolLayout.Type)[]) {
  const protocols = new Map<number, { versions: string[]; source: string }>();
  const sorted = [...layouts].sort((a, b) => a.protocolVersion - b.protocolVersion ||
    a.minecraftVersion.localeCompare(b.minecraftVersion));
  for (const layout of sorted) {
    const source = `${renderConstants(layout)}\n\n${layout.payloads.map(renderPacket).join("\n")}`;
    const prior = protocols.get(layout.protocolVersion);
    if (!prior) {
      protocols.set(layout.protocolVersion, { versions: [layout.minecraftVersion], source });
    } else if (prior.source === source) {
      prior.versions.push(layout.minecraftVersion);
    } else {
      return yield* new CodegenFailed({
        message: `Minecraft ${prior.versions.join(", ")} and ${layout.minecraftVersion} share protocol ${layout.protocolVersion} but have different generated layouts`,
      });
    }
  }

  const modules = [...protocols].map(([protocol, { versions, source }]) => {
    const body = source.trimEnd().split("\n").map((line) => line ? `    ${line}` : "").join("\n");
    return `/// Minecraft Java ${versions.join(", ")}.
pub mod v${protocol} {
    use super::{read_varint, take, write_varint};

${body}
}`;
  });
  const cases = [...protocols.keys()].map((protocol) =>
    `        v${protocol}::PROTOCOL_VERSION => Some(v${protocol}::PACKET_IDS),`);
  return `// Generated from Mojang's Java servers and packet reports.
${wireHelpers}
${modules.join("\n\n")}

pub type PacketId = (&'static str, &'static str, &'static str, i32);

/// Returns the packet table for the protocol number from the Java handshake.
pub fn packet_ids(protocol: i32) -> Option<&'static [PacketId]> {
    match protocol {
${cases.join("\n")}
        _ => None,
    }
}
`;
});
