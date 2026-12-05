# check=skip=InvalidDefaultArgInFrom
# (GRAALVM has no default on purpose: CI passes the version the distribution's manifest pins.)
# Paper with the Minekube runtime, ghcr.io/minekube/minekube-paper: the pinned Paper build and the runtime jar of
# one distribution (`bun run dist`), on the GraalVM that distribution pins. CI (`paper-image` in ci.yml) builds it
# with a context holding `paper.jar` and `minekube-paper-runtime.jar`. Nothing in it is specific to one server:
# `server.properties`, `connector.json` and the games come from where it runs, and its state lives in /data.
ARG GRAALVM
FROM container-registry.oracle.com/graalvm/jdk:${GRAALVM}-ol10

COPY paper.jar minekube-paper-runtime.jar /opt/minekube/
# Paperclip patches the server and fetches its libraries here, once, so a start downloads nothing and writes only
# to /data.
RUN java -Dpaperclip.patchonly=true -DbundlerRepoDir=/opt/minekube/paper -jar /opt/minekube/paper.jar \
  && mkdir /data && chown 1000:1000 /data

# Not root. Native libraries are unpacked into /tmp and loaded from there (the connector, and Truffle's, whose
# cache would otherwise go to a home on the read-only image), so /tmp must allow executing them.
USER 1000:1000
WORKDIR /data
# The EULA is the operator's to accept: -Dcom.mojang.eula.agree=true in JAVA_TOOL_OPTIONS, with the heap.
ENTRYPOINT ["java", "--enable-native-access=ALL-UNNAMED", "-DbundlerRepoDir=/opt/minekube/paper", "-Dpolyglot.engine.userResourceCache=/tmp/polyglot", "-jar", "/opt/minekube/paper.jar", "--nogui", "--add-plugin=/opt/minekube/minekube-paper-runtime.jar"]
