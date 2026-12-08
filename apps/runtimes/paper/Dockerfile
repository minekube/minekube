# check=skip=InvalidDefaultArgInFrom
# (GRAALVM has no default on purpose: CI passes the version the distribution's manifest pins.)
# Paper with the Minekube runtime, ghcr.io/minekube/minekube-paper:<version>: one Paper build of `versions.json` and
# the runtime jar of one distribution (`bun run dist`), on the GraalVM that distribution pins. CI (`paper-image` in
# ci.yml) builds it once per version with a context holding `paper.jar` and `minekube-paper-runtime.jar`. Nothing in
# it is specific to one server: `server.properties`, `connector.json` and the games come from where it runs, and its
# state lives in /data. A start downloads nothing: the server and every library it and the runtime load are in it.
ARG GRAALVM
FROM container-registry.oracle.com/graalvm/jdk:${GRAALVM}-ol10

# Paperclip patches the server and fetches its libraries into /opt/minekube/paper.
COPY paper.jar /opt/minekube/
RUN java -Dpaperclip.patchonly=true -DbundlerRepoDir=/opt/minekube/paper -jar /opt/minekube/paper.jar

# The runtime's libraries (`libraries` in its plugin.yml: Kotlin, GraalJS), which Paper otherwise downloads on the
# first start, about 16 s of it: Paper's own LibraryLoader resolves them here into /opt/minekube/libraries, the
# Maven repository it reads them from on every start (see `start` below).
COPY minekube-paper-runtime.jar /opt/minekube/
RUN <<'EOF'
set -eu
mkdir /tmp/libraries
cat > /tmp/libraries/Libraries.java <<'JAVA'
import java.util.jar.JarFile;
import java.util.logging.Logger;
import org.bukkit.plugin.PluginDescriptionFile;
import org.bukkit.plugin.java.LibraryLoader;

/** Resolves the libraries of the plugin jar args[0] into ./libraries, as Paper does when it loads the plugin. */
class Libraries {
    public static void main(String[] args) throws Exception {
        try (var jar = new JarFile(args[0])) {
            var plugin = new PluginDescriptionFile(jar.getInputStream(jar.getEntry("plugin.yml")));
            new LibraryLoader(Logger.getLogger("Libraries")).createLoader(plugin);
        }
    }
}
JAVA
cd /opt/minekube
java -cp "$(find paper/libraries -name '*.jar' | paste -sd:)" /tmp/libraries/Libraries.java minekube-paper-runtime.jar
# The log the resolution wrote.
rm -r /tmp/libraries logs
mkdir /data && chown 1000:1000 /data
EOF

# Paper resolves plugin libraries from ./libraries, in /data. Where /data has none, the image's are linked there,
# read-only: a fresh volume starts without a download, and one with libraries of its own keeps them.
COPY --chmod=755 <<'EOF' /opt/minekube/start
#!/bin/sh
[ -e libraries ] || [ -L libraries ] || ln -s /opt/minekube/libraries libraries
exec java --enable-native-access=ALL-UNNAMED -DbundlerRepoDir=/opt/minekube/paper \
  -Dpolyglot.engine.userResourceCache=/tmp/polyglot \
  -jar /opt/minekube/paper.jar --nogui --add-plugin=/opt/minekube/minekube-paper-runtime.jar "$@"
EOF

# Nobody reads a hosted server's platform types (`plugins/Minekube/types`), and a start on a fresh /data would write
# them again: seconds on a server limited to a few cores.
ENV MINEKUBE_TYPES=0

# Not root. Native libraries are unpacked into /tmp and loaded from there (the connector, and Truffle's, whose
# cache would otherwise go to a home on the read-only image), so /tmp must allow executing them.
USER 1000:1000
WORKDIR /data
# The EULA is the operator's to accept: -Dcom.mojang.eula.agree=true in JAVA_TOOL_OPTIONS, with the heap. Arguments
# go to Paper.
ENTRYPOINT ["/opt/minekube/start"]
