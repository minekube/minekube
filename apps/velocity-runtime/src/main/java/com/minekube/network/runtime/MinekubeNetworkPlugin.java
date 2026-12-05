package com.minekube.network.runtime;

import com.google.inject.Inject;
import com.velocitypowered.api.event.Subscribe;
import com.velocitypowered.api.event.proxy.ProxyInitializeEvent;
import com.velocitypowered.api.event.proxy.ProxyShutdownEvent;
import com.velocitypowered.api.plugin.annotation.DataDirectory;
import com.velocitypowered.api.proxy.ProxyServer;
import java.io.IOException;
import java.io.InputStream;
import java.net.URISyntaxException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.HashSet;
import java.util.Set;
import java.util.jar.JarEntry;
import java.util.jar.JarFile;

/**
 * The Velocity plugin. Velocity loads a plugin from its one jar and has no library loading, so this class,
 * which needs nothing but Velocity, puts the libraries shipped in the jar (Kotlin, GraalJS) on the plugin's
 * class path before it loads the runtime, {@code MinekubeNetwork}. Java, because Kotlin is one of them.
 */
public final class MinekubeNetworkPlugin {
  private final ProxyServer proxy;
  private final Path dataDirectory;
  private AutoCloseable runtime;
  private AutoCloseable connector;

  @Inject
  public MinekubeNetworkPlugin(ProxyServer proxy, @DataDirectory Path dataDirectory) {
    this.proxy = proxy;
    this.dataDirectory = dataDirectory;
  }

  @Subscribe
  public void onInitialize(ProxyInitializeEvent event) throws Exception {
    for (Path library : extractLibraries()) proxy.getPluginManager().addToClasspath(this, library);
    runtime = (AutoCloseable) Class.forName("com.minekube.network.runtime.MinekubeNetwork", true, getClass().getClassLoader())
        .getConstructor(Object.class, ProxyServer.class, Path.class)
        .newInstance(this, proxy, dataDirectory);
    // With a `connector.json`, players and backends go through Minekube's connector (see `VelocityConnector`).
    Path config = dataDirectory.resolve("connector.json");
    if (Files.exists(config)) {
      connector = (AutoCloseable) Class.forName("com.minekube.network.runtime.connector.VelocityConnector", true, getClass().getClassLoader())
          .getConstructor(ProxyServer.class, Path.class, Path.class)
          .newInstance(proxy, dataDirectory, config);
    }
  }

  @Subscribe
  public void onShutdown(ProxyShutdownEvent event) throws Exception {
    if (connector != null) connector.close();
    if (runtime != null) runtime.close();
  }

  /** Copies `libraries/*.jar` out of this plugin's jar into the data directory, keeping copies of the same size. */
  private Set<Path> extractLibraries() throws IOException, URISyntaxException {
    Path jar = Path.of(getClass().getProtectionDomain().getCodeSource().getLocation().toURI());
    Path directory = Files.createDirectories(dataDirectory.resolve("libraries"));
    Set<Path> libraries = new HashSet<>();
    try (JarFile file = new JarFile(jar.toFile())) {
      for (JarEntry entry : file.stream().toList()) {
        String name = entry.getName();
        if (!name.startsWith("libraries/") || !name.endsWith(".jar")) continue;
        Path target = directory.resolve(name.substring("libraries/".length()));
        if (!Files.exists(target) || Files.size(target) != entry.getSize()) {
          try (InputStream input = file.getInputStream(entry)) {
            Files.copy(input, target, StandardCopyOption.REPLACE_EXISTING);
          }
        }
        libraries.add(target);
      }
    }
    // Versions an older jar shipped.
    try (var existing = Files.list(directory)) {
      for (Path stale : existing.filter(path -> !libraries.contains(path)).toList()) Files.delete(stale);
    }
    return libraries;
  }
}
