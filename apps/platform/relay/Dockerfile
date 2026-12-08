# minekube-relay as an image: the binary built for Linux on the runner of the image's platform, where Cargo's
# cache lives across runs (`.github/workflows/relay-image.yml`), copied into a base with glibc and the CA
# certificates for the registry's TLS, nothing else. The build context is a directory holding just the binary:
#   cargo build --release --locked -p relay && docker build -f apps/platform/relay/Dockerfile target/release
FROM gcr.io/distroless/cc-debian13
COPY minekube-relay /usr/local/bin/minekube-relay
# The relay key and the TLS certificate live here; mount a volume so they outlive the container.
WORKDIR /data
ENTRYPOINT ["/usr/local/bin/minekube-relay"]
