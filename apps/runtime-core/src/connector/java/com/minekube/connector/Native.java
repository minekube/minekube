package com.minekube.connector;

import static java.lang.foreign.ValueLayout.ADDRESS;
import static java.lang.foreign.ValueLayout.JAVA_INT;
import static java.lang.foreign.ValueLayout.JAVA_LONG;
import static java.lang.foreign.ValueLayout.JAVA_SHORT;

import java.io.IOException;
import java.io.InputStream;
import java.lang.foreign.Arena;
import java.lang.foreign.FunctionDescriptor;
import java.lang.foreign.Linker;
import java.lang.foreign.MemorySegment;
import java.lang.foreign.SymbolLookup;
import java.lang.invoke.MethodHandle;
import java.lang.invoke.MethodHandles;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.Arrays;
import java.util.Locale;

/**
 * The connector's C ABI ({@code packages/connector/src/ffi.rs}) bound through FFM. One native library per
 * process; the callbacks are static and go to {@link Connector#events}.
 */
final class Native {
  private static final Linker LINKER = Linker.nativeLinker();
  private final MethodHandle start;
  private final MethodHandle id;
  private final MethodHandle servers;
  final MethodHandle write;
  final MethodHandle pause;
  final MethodHandle resume;
  final MethodHandle close;
  private final MethodHandle stop;

  private Native(SymbolLookup symbols) {
    start = downcall(symbols, "mk_start", FunctionDescriptor.of(ADDRESS, ADDRESS, JAVA_LONG, ADDRESS, JAVA_LONG,
        ADDRESS, ADDRESS, ADDRESS, ADDRESS, ADDRESS, ADDRESS, JAVA_LONG));
    id = downcall(symbols, "mk_id", FunctionDescriptor.of(JAVA_LONG, ADDRESS, ADDRESS, JAVA_LONG));
    servers = downcall(symbols, "mk_servers", FunctionDescriptor.of(JAVA_LONG, ADDRESS, ADDRESS, JAVA_LONG));
    // Short and called for every packet: critical, which also lets it read a heap buffer in place.
    write = downcall(symbols, "mk_write", FunctionDescriptor.of(JAVA_INT, ADDRESS, JAVA_LONG, ADDRESS, JAVA_LONG), Linker.Option.critical(true));
    pause = downcall(symbols, "mk_pause", FunctionDescriptor.ofVoid(ADDRESS, JAVA_LONG));
    resume = downcall(symbols, "mk_resume", FunctionDescriptor.ofVoid(ADDRESS, JAVA_LONG));
    close = downcall(symbols, "mk_close", FunctionDescriptor.ofVoid(ADDRESS, JAVA_LONG));
    stop = downcall(symbols, "mk_stop", FunctionDescriptor.ofVoid(ADDRESS));
  }

  private static MethodHandle downcall(SymbolLookup symbols, String name, FunctionDescriptor descriptor, Linker.Option... options) {
    return LINKER.downcallHandle(symbols.find(name).orElseThrow(() -> new IllegalStateException(name + " is missing")), descriptor, options);
  }

  private static MemorySegment upcall(String name, FunctionDescriptor descriptor) {
    try {
      MethodHandle target = MethodHandles.lookup().findStatic(Connector.class, name, descriptor.toMethodType());
      return LINKER.upcallStub(target, descriptor, Arena.global());
    } catch (ReflectiveOperationException failure) {
      throw new IllegalStateException(failure);
    }
  }

  private static Native loaded;

  /** Loads the library shipped in this jar for this machine, copied into {@code directory/natives}. */
  static synchronized Native load(Path directory) throws IOException {
    if (loaded != null) return loaded;
    String file = System.mapLibraryName("minekube_connector");
    String resource = "natives/" + platform() + "/" + file;
    byte[] bytes;
    try (InputStream input = Native.class.getClassLoader().getResourceAsStream(resource)) {
      if (input == null) throw new IOException("This build has no connector for " + platform() + " (" + resource + ")");
      bytes = input.readAllBytes();
    }
    Path target = Files.createDirectories(directory.resolve("natives")).resolve(file);
    if (!Files.exists(target) || !Arrays.equals(Files.readAllBytes(target), bytes)) {
      Path temporary = Files.createTempFile(target.getParent(), file, ".tmp");
      Files.write(temporary, bytes);
      Files.move(temporary, target, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
    }
    return loaded = new Native(SymbolLookup.libraryLookup(target, Arena.global()));
  }

  /** {@code <os>-<arch>} as the build names the folders under {@code natives/}. */
  static String platform() {
    String os = System.getProperty("os.name").toLowerCase(Locale.ROOT);
    String arch = System.getProperty("os.arch").toLowerCase(Locale.ROOT);
    String osName = os.contains("mac") ? "macos" : os.contains("win") ? "windows" : "linux";
    String archName = arch.equals("amd64") || arch.equals("x86_64") ? "x86_64" : arch.equals("aarch64") || arch.equals("arm64") ? "aarch64" : arch;
    return osName + "-" + archName;
  }

  MemorySegment start(String config, Path directory) {
    try (Arena arena = Arena.ofConfined()) {
      byte[] configBytes = config.getBytes(StandardCharsets.UTF_8);
      byte[] directoryBytes = directory.toString().getBytes(StandardCharsets.UTF_8);
      MemorySegment error = arena.allocate(1024);
      MemorySegment handle = (MemorySegment) start.invokeExact(
          arena.allocateFrom(java.lang.foreign.ValueLayout.JAVA_BYTE, configBytes), (long) configBytes.length,
          arena.allocateFrom(java.lang.foreign.ValueLayout.JAVA_BYTE, directoryBytes), (long) directoryBytes.length,
          upcall("onSession", FunctionDescriptor.ofVoid(JAVA_LONG, ADDRESS, JAVA_LONG, JAVA_SHORT, ADDRESS, JAVA_LONG)),
          upcall("onData", FunctionDescriptor.ofVoid(JAVA_LONG, ADDRESS, JAVA_LONG)),
          upcall("onWritable", FunctionDescriptor.ofVoid(JAVA_LONG)),
          upcall("onClosed", FunctionDescriptor.ofVoid(JAVA_LONG, ADDRESS, JAVA_LONG)),
          upcall("onLog", FunctionDescriptor.ofVoid(JAVA_INT, ADDRESS, JAVA_LONG)),
          error, error.byteSize());
      if (handle.equals(MemorySegment.NULL)) throw new IllegalStateException(error.getString(0));
      return handle;
    } catch (RuntimeException | Error failure) {
      throw failure;
    } catch (Throwable failure) {
      throw new IllegalStateException(failure);
    }
  }

  private String text(MethodHandle call, MemorySegment handle) {
    try (Arena arena = Arena.ofConfined()) {
      MemorySegment buffer = arena.allocate(64 * 1024);
      long len = (long) call.invokeExact(handle, buffer, buffer.byteSize());
      if (len < 0) throw new IllegalStateException("the connector's answer did not fit");
      return new String(buffer.asSlice(0, len).toArray(java.lang.foreign.ValueLayout.JAVA_BYTE), StandardCharsets.UTF_8);
    } catch (RuntimeException | Error failure) {
      throw failure;
    } catch (Throwable failure) {
      throw new IllegalStateException(failure);
    }
  }

  String id(MemorySegment handle) {
    return text(id, handle);
  }

  String servers(MemorySegment handle) {
    return text(servers, handle);
  }

  void stop(MemorySegment handle) {
    try {
      stop.invokeExact(handle);
    } catch (Throwable failure) {
      throw new IllegalStateException(failure);
    }
  }
}
