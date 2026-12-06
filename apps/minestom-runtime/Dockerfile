# check=skip=InvalidDefaultArgInFrom
# (GRAALVM has no default on purpose: CI passes the version the distribution's manifest pins.)
# Minestom with the Minekube runtime, ghcr.io/minekube/minekube-minestom: the runtime jar of one distribution
# (`bun run dist`) and the pinned Minestom with every library it loads, on the GraalVM that distribution pins. CI
# (`minestom-image` in ci.yml) builds it with a context holding `minekube-minestom-runtime.jar` and `minestom/`, the
# jars of Gradle's `serverLibraries`. Nothing in it is specific to one server: `server.properties`, `connector.json`
# and the games come from where it runs, and its state lives in /data.
ARG GRAALVM
FROM container-registry.oracle.com/graalvm/jdk:${GRAALVM}-ol10

COPY minekube-minestom-runtime.jar /opt/minekube/
COPY minestom/ /opt/minekube/minestom/
RUN mkdir /data && chown 1000:1000 /data

# Not root. Native libraries are unpacked into /tmp and loaded from there (the connector, and Truffle's, whose
# cache would otherwise go to a home on the read-only image), so /tmp must allow executing them. Minestom is no
# Mojang server: there is no EULA to accept.
USER 1000:1000
WORKDIR /data
ENTRYPOINT ["java", "--enable-native-access=ALL-UNNAMED", "-Dpolyglot.engine.userResourceCache=/tmp/polyglot", "-cp", "/opt/minekube/minekube-minestom-runtime.jar:/opt/minekube/minestom/*", "com.minekube.minestom.Launcher"]
