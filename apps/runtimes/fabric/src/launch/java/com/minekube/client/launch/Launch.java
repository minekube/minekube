package com.minekube.client.launch;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.lang.invoke.MethodHandle;
import java.lang.invoke.MethodHandles;
import java.lang.invoke.MethodType;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

/**
 * Starts a Minecraft client with arguments its command line does not show: {@code mk client --account} passes the
 * account's access token on standard input, one argument per line until it ends, as Prism Launcher passes a session,
 * since other users of the machine can read a process's command line. The first argument names the main class to run
 * (Minecraft's, or Fabric's for Minecraft), the rest are its own; the lines follow them.
 *
 * <p>Java, not Kotlin: it runs before Fabric, which loads Kotlin as a mod. Java 8 bytecode, as Prism Launcher's own
 * launch class, so it starts any Minecraft on the Java that version needs.
 */
public final class Launch {
    private Launch() {}

    public static void main(String[] args) throws Throwable {
        if (args.length == 0) throw new IllegalArgumentException("Launch takes the main class to run, then its arguments");
        List<String> all = new ArrayList<>(Arrays.asList(args).subList(1, args.length));
        all.addAll(standardInput());
        Class<?> main = Class.forName(args[0], false, ClassLoader.getSystemClassLoader());
        MethodHandle run = MethodHandles.publicLookup().findStatic(main, "main", MethodType.methodType(void.class, String[].class));
        run.invokeExact(all.toArray(new String[0]));
    }

    /** Each line of standard input until it ends; the client reads nothing from it after. */
    private static List<String> standardInput() throws IOException {
        List<String> lines = new ArrayList<>();
        BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        for (String line = in.readLine(); line != null; line = in.readLine()) lines.add(line);
        return lines;
    }
}
