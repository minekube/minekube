# Minecraft Java protocol codegen

This prototype generates a standalone Rust module from an official Mojang Java Edition server JAR. It runs the vanilla data generator in a temporary directory, reads `reports/packets.json` for packet IDs by phase and direction, then inspects selected `StreamCodec` implementations with `javap` to derive payload field types and wire order. Effect Schema validates the resulting [protocol layout](protocol-layout.ts) before the [Rust renderer](render-rust.ts) consumes it.

## Run

Use Bun, `unzip`, and a JDK that supports the server version (`java` and `javap` on `PATH`). From the repository root, pass the exact Minecraft Java version:

```sh
bun install --frozen-lockfile
bun tools/java-protocol-codegen/generate.ts 26.3 /path/to/generated.rs
```

The CLI looks up the version in [Mojang's version manifest](https://piston-meta.mojang.com/mc/game/version_manifest_v2.json), downloads the server JAR into its temporary directory, and verifies its size and SHA-1 before running Java. To use a JAR already on disk, pass its path instead:

```sh
bun tools/java-protocol-codegen/generate.ts /path/to/server.jar /path/to/generated.rs
```

For review or a diff between versions, add `--schema-output /path/to/packet-layout.json`. The JSON contains the Minecraft and protocol versions, the full packet ID table, and the extracted payloads. Each payload's fields are in wire order and retain their Java names. `varint` and fixed-width `i32` are distinct wire types even though both render as Rust `i32`.

## Version catalog and proxy tables

```sh
bun tools/java-protocol-codegen/generate.ts versions
bun tools/java-protocol-codegen/generate.ts versions --all
bun tools/java-protocol-codegen/generate.ts multi 26.2 26.3 \
  --output generated.rs --schema-output packet-layouts.json
```

`versions` lists releases from Mojang; `--all` includes snapshots and historical entries. This is the download catalog. The tested codec coverage is below. `multi` emits one Rust module with a submodule per protocol number (for example `v776` and `v777`) and an optional JSON array of the validated layouts. A proxy can call `packet_ids(protocol)` using the protocol number from the Java handshake. It returns `None` for an unknown number. Releases sharing a protocol number can share a module when their generated layouts match.

The generated tables and payloads let a proxy understand different client versions. Translation between different client and backend protocols also needs version-specific session behavior and packet or registry conversion.

| Tested Java release | Protocol version | Packet IDs | Payload codecs |
|---|---:|---:|---:|
| 26.2 | 776 | 256 | 4 |
| 26.3 | 777 | 260 | 4 |

The generated Rust compiles standalone. The four payload codecs (Keep Alive, Ping, Set Health, Login Compression) were compared byte-for-byte against Mojang's `StreamCodec` output for both releases. They operate on a single payload, without its packet ID or framing. The generator rejects unrecognized bytecode for these four codecs. Composite and registry-dependent codecs, conditional fields, and integration into Geyserite are outside this prototype.

## What PrismarineJS does

[`node-minecraft-protocol`](https://github.com/PrismarineJS/node-minecraft-protocol/blob/master/src/transforms/serializer.js) reads `protocol.json` via `minecraft-data` and compiles it into JavaScript serializers and parsers using ProtoDef. The [protocol update guide](https://github.com/PrismarineJS/minecraft-data/blob/master/doc/protocol.md) describes manually updating layouts from sources including decompiled Minecraft changes, then compiling the YAML schema to JSON. The separate [JAR extractor](https://github.com/PrismarineJS/minecraft-jar-extractor#protocol-extractor) extracts class-to-ID mappings and some field information. The [Fabric data generator](https://github.com/PrismarineJS/minecraft-data-generator/tree/main/mc/26.3) handles game data such as blocks, items, and entities.

For wider coverage, extend the layout and extractor as new wire types and codec patterns are understood. Keep explicitly maintained implementations for layouts that cannot be derived, with payload checks against the matching Mojang version.
