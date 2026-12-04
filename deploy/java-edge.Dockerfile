FROM rust:1.96.1-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock rust-toolchain.toml ./
COPY apps/java-edge ./apps/java-edge
RUN cargo build --locked --release -p minekube-java-edge

FROM debian:bookworm-slim
COPY --from=build /src/target/release/minekube-java-edge /usr/local/bin/minekube-java-edge
USER 10001:10001
ENV JAVA_BIND=0.0.0.0:25565
EXPOSE 25565/tcp
ENTRYPOINT ["/usr/local/bin/minekube-java-edge"]
