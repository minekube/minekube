package com.minekube.minestom;

import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.lang.reflect.InvocationTargetException;
import java.net.URISyntaxException;
import java.net.URL;
import java.net.URLClassLoader;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import java.util.jar.JarEntry;
import java.util.jar.JarFile;
import java.util.zip.CRC32;

/**
 * The Minekube runtime's entry on Minestom, which is a library, so the runtime is the server's main program:
 * {@code java -cp minekube-minestom-runtime.jar:<Minestom and its libraries> com.minekube.minestom.Launcher}. The
 * runtime's own libraries (Kotlin, GraalJS, ASM, Netty, SLF4J's bridge to java.util.logging) and its classes ship
 * inside this jar under {@code libraries/}; this class, which needs nothing but the JDK, copies them into
 * {@code minekube/libraries} and loads them together with the class path in one class loader, so Minestom's SLF4J
 * finds the bridge and bundles see Minestom's classes. Java, because Kotlin is one of the libraries.
 */
public final class Launcher {
  private Launcher() {}

  public static void main(String[] args) throws Throwable {
    // One line per record, as Paper and Velocity log, unless the operator set a format.
    if (System.getProperty("java.util.logging.SimpleFormatter.format") == null) {
      System.setProperty("java.util.logging.SimpleFormatter.format", "[%1$tT %4$s] [%3$s] %5$s%6$s%n");
    }
    Path jar = Path.of(Launcher.class.getProtectionDomain().getCodeSource().getLocation().toURI());
    List<URL> urls = new ArrayList<>();
    for (Path library : extractLibraries(jar, Files.createDirectories(Path.of("minekube", "libraries")))) urls.add(library.toUri().toURL());
    // The class path: Minestom and its libraries, and this jar for its native connector library.
    for (String entry : System.getProperty("java.class.path", "").split(File.pathSeparator)) {
      if (!entry.isEmpty()) urls.add(Path.of(entry).toUri().toURL());
    }
    URLClassLoader loader = new URLClassLoader("minekube", urls.toArray(URL[]::new), ClassLoader.getPlatformClassLoader());
    Thread.currentThread().setContextClassLoader(loader);
    try {
      Class.forName("com.minekube.minestom.Minekube", true, loader).getMethod("main", String[].class).invoke(null, (Object) args);
    } catch (InvocationTargetException failure) {
      throw failure.getTargetException();
    }
  }

  /** Copies {@code libraries/*.jar} out of {@code jar} into {@code directory}, keeping copies with the same checksum. */
  private static Set<Path> extractLibraries(Path jar, Path directory) throws IOException, URISyntaxException {
    Set<Path> libraries = new LinkedHashSet<>(); // in the jar's order, so the class path is the same on every start
    try (JarFile file = new JarFile(jar.toFile())) {
      for (JarEntry entry : file.stream().toList()) {
        String name = entry.getName();
        if (!name.startsWith("libraries/") || !name.endsWith(".jar")) continue;
        Path target = directory.resolve(name.substring("libraries/".length()));
        if (!Files.exists(target) || crc(target) != entry.getCrc()) {
          Path partial = Files.createTempFile(directory, ".", ".jar");
          try (InputStream input = file.getInputStream(entry)) {
            Files.copy(input, partial, StandardCopyOption.REPLACE_EXISTING);
          }
          Files.move(partial, target, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
        }
        libraries.add(target);
      }
    }
    // Versions an older jar shipped; not the partial copies (dot files) of another server starting here at once.
    try (var existing = Files.list(directory)) {
      for (Path stale : existing.filter(path -> !libraries.contains(path) && !path.getFileName().toString().startsWith(".")).toList()) {
        Files.deleteIfExists(stale);
      }
    }
    return libraries;
  }

  private static long crc(Path file) throws IOException {
    CRC32 crc = new CRC32();
    try (InputStream input = Files.newInputStream(file)) {
      byte[] buffer = new byte[1 << 16];
      for (int read; (read = input.read(buffer)) >= 0; ) crc.update(buffer, 0, read);
    }
    return crc.getValue();
  }
}
