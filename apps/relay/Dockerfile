# syntax=docker/dockerfile:1.7
# minekube-relay as an image. Built from the repository root (`docker build -f apps/relay/Dockerfile .`), which
# `apps/relay/Dockerfile.dockerignore` narrows to the Rust workspace. CI publishes it (`.github/workflows/relay-image.yml`).
FROM rust:1.96.1-slim-trixie AS build
WORKDIR /src
COPY . .
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/target \
    cargo build --release --locked -p relay && cp target/release/minekube-relay /minekube-relay

# glibc and the CA certificates for the registry's TLS, nothing else.
FROM gcr.io/distroless/cc-debian13
COPY --from=build /minekube-relay /usr/local/bin/minekube-relay
# The relay key and the TLS certificate live here; mount a volume so they outlive the container.
WORKDIR /data
ENTRYPOINT ["/usr/local/bin/minekube-relay"]
