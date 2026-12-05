package com.minekube.typegen

import java.lang.reflect.AnnotatedElement
import java.lang.reflect.AnnotatedType
import java.lang.reflect.Executable
import java.lang.reflect.GenericArrayType
import java.lang.reflect.Method
import java.lang.reflect.Modifier
import java.lang.reflect.ParameterizedType
import java.lang.reflect.Type
import java.lang.reflect.TypeVariable
import java.lang.reflect.WildcardType
import java.net.URI
import java.nio.file.FileSystems
import java.nio.file.Files
import java.nio.file.Path
import java.util.jar.JarFile

/**
 * Writes TypeScript declarations for every public class in the given jars, as GraalJS exposes
 * them to games: instance members on `pkg.Name`, static members on `pkg.Name$static`, and
 * `JavaClasses` / `JavaEvents` maps keyed by binary class name.
 */
fun main(args: Array<String>) {
    val output = Path.of(args[0])
    val loader = Thread.currentThread().contextClassLoader
    val classes = args.drop(1).flatMap { jar ->
        JarFile(jar).use { file ->
            file.entries().asSequence().map { it.name }
                .filter { it.endsWith(".class") && !it.endsWith("module-info.class") && !it.endsWith("package-info.class") }
                .map { it.removeSuffix(".class").replace('/', '.') }
                .toList()
        }
    }.mapNotNull { name -> runCatching { Class.forName(name, false, loader) }.getOrNull() }
        .filter(::visible)
        .sortedBy { it.name }
    Files.createDirectories(output.parent)
    val generator = Generator(classes, registrableEvents(loader), Nullability(loader))
    Files.writeString(output, generator.render())
    Files.writeString(output.resolveSibling("index.d.ts"), renderIndex(output.fileName.toString()))
    val schemas = output.resolveSibling("schemas.ts")
    Files.writeString(schemas, generator.renderSchemas())
    println("Wrote ${classes.size} classes to $output and their value schemas to $schemas")
}

/**
 * The classes a listener can be registered for, by the platform the jars are: Bukkit's events (Paper) are the
 * classes below `Event` with a `getHandlerList`, Velocity's are the classes of its event packages (Velocity
 * dispatches any object, and its own events have no common base). Other APIs (the Minecraft client) have none.
 */
private fun registrableEvents(loader: ClassLoader): (Class<*>) -> Boolean {
    fun find(name: String) = runCatching { Class.forName(name, false, loader) }.getOrNull()
    val bukkit = find("org.bukkit.event.Event")
    if (bukkit != null) {
        return { type ->
            bukkit.isAssignableFrom(type) && type != bukkit &&
                generateSequence(type) { it.superclass }.takeWhile { it != bukkit }
                    .any { owner -> owner.declaredMethods.any { it.name == "getHandlerList" && Modifier.isStatic(it.modifiers) } }
        }
    }
    val velocity = find("com.velocitypowered.api.event.EventManager")
    if (velocity != null) return { type -> type.packageName.startsWith(velocity.packageName + ".") && type.enclosingClass == null }
    return { false }
}

private fun visible(type: Class<*>): Boolean =
    Modifier.isPublic(type.modifiers) && !type.isSynthetic && !type.isAnonymousClass && !type.isLocalClass &&
        !type.isAnnotation && type.packageName.isNotEmpty() && (type.enclosingClass?.let(::visible) ?: true)

private val reserved = setOf(
    "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete", "do", "else", "enum",
    "export", "extends", "false", "finally", "for", "function", "if", "import", "in", "instanceof", "new", "null",
    "return", "super", "switch", "this", "throw", "true", "try", "typeof", "var", "void", "while", "with",
    "implements", "interface", "let", "package", "private", "protected", "public", "static", "yield", "arguments",
    "eval", "await", "any", "number", "string", "boolean", "symbol", "object", "unknown", "never",
)

private fun safe(name: String) = if (name in reserved) "${name}_" else name

private class Generator(private val scanned: List<Class<*>>, private val registrableEvent: (Class<*>) -> Boolean, private val nulls: Nullability) {
    // Games read and write their own files (recordings, saves) through the JDK, so these always get members.
    private val jdkRoots = listOf("java.nio.file.Files", "java.nio.file.Paths", "java.nio.file.StandardOpenOption", "java.io.File")
    private val expanded = linkedSetOf<Class<*>>().apply { addAll(scanned); addAll(jdkRoots.map(Class<*>::forName)) }
    private val opaque = sortedSetOf<Class<*>>(compareBy { it.name })
    private val roots = sortedSetOf<String>()
    // `java.io`: the resources `Resource` marks hand over (readers, streams). Exceptions get members wherever
    // they live, since `Throws` makes them a typed failure that code inspects.
    private val jdkPackages = setOf("java.util", "java.util.function", "java.nio.file", "java.io")
    private val jdkClasses = setOf(
        "java.lang.Iterable", "java.lang.Comparable", "java.lang.Runnable", "java.lang.AutoCloseable", "java.lang.Enum",
    )

    // Every public exception of those packages and `java.lang`, referenced or not, so a typed failure can be
    // matched with `instanceof` (`Java.type("java.nio.file.FileAlreadyExistsException")`).
    init {
        val jrt = FileSystems.getFileSystem(URI.create("jrt:/"))
        for (pkg in (jdkPackages + "java.lang").sorted()) {
            val modules = jrt.getPath("/packages", pkg).takeIf(Files::exists) ?: continue
            val names = Files.list(modules).use { it.toList() }.flatMap { module ->
                Files.list(module.resolve(pkg.replace('.', '/'))).use { files -> files.toList() }
                    .map { it.fileName.toString() }
                    .filter { it.endsWith(".class") }
                    .map { "$pkg.${it.removeSuffix(".class")}" }
            }
            names.sorted()
                .mapNotNull { runCatching { Class.forName(it, false, ClassLoader.getPlatformClassLoader()) }.getOrNull() }
                .filter { visible(it) && Throwable::class.java.isAssignableFrom(it) }
                .forEach { expanded += it }
        }
    }

    /**
     * Registry-backed types that are not enums (`Sound`, `Biome`, …), keyed by the `RegistryKey` field
     * Paper declares for them. Read from the fields' generic types, without initializing any class.
     */
    private val registries: Map<Class<*>, String> = scanned.firstOrNull { it.name == "io.papermc.paper.registry.RegistryKey" }
        ?.declaredFields.orEmpty().sortedBy { it.name }
        .filter { Modifier.isStatic(it.modifiers) && Modifier.isPublic(it.modifiers) }
        .mapNotNull { field ->
            val argument = (field.genericType as? ParameterizedType)?.actualTypeArguments?.singleOrNull()
            val type = when (argument) {
                is Class<*> -> argument
                is ParameterizedType -> argument.rawType as? Class<*>
                else -> null
            }
            type?.takeIf { !it.isEnum && it in scanned }?.let { it to field.name }
        }
        .distinctBy { it.first }
        .sortedBy { it.first.name }
        .toMap()

    /**
     * Data only, no logic: Effect Schemas for the Java values a game's messages and Commands carry,
     * and how each class converts. `java.util.UUID` is its string, every enum of the scanned jars its
     * constant names, and every registry type its key (`minecraft:entity.player.levelup`). Enum
     * constants are read from the class file, without initializing the class. The conversion itself is
     * generic code in `@minekube/games` (`fromJava`, `toJava`).
     */
    fun renderSchemas(): String = buildString {
        val uuid = java.util.UUID::class.java
        val enums = scanned.filter { it.isEnum }
        appendLine("// Generated by `generateTypes`. Do not edit.")
        appendLine("/// <reference path=\"./index.d.ts\" />")
        appendLine("import { Schema } from \"effect\";")
        appendLine()
        appendLine("// A namespaced key, as `Key.key` accepts it.")
        appendLine("const key = /^[a-z0-9_.-]+:[a-z0-9_.\\/-]+$/;")
        appendLine()
        appendLine("/** The data form of a Java value in a message, keyed by binary class name. */")
        appendLine("export const Schemas = {")
        appendLine("  \"${uuid.name}\": Schema.String.check(Schema.isUUID()).pipe(Schema.brand(\"${uuid.name}\")),")
        for (type in enums) {
            val constants = type.declaredFields.filter { it.isEnumConstant }.sortedBy { it.name }.joinToString(", ") { "\"${it.name}\"" }
            appendLine("  \"${type.name}\": Schema.Literals([$constants]),")
        }
        for (type in registries.keys) appendLine("  \"${type.name}\": Schema.String.check(Schema.isPattern(key)).pipe(Schema.brand(\"${type.name}\")),")
        appendLine("} as const;")
        appendLine()
        appendLine("/** A class with a data form, and the Java value it stands for. */")
        appendLine("export interface JavaValues {")
        appendLine("  \"${uuid.name}\": ${ref(uuid)};")
        for (type in enums + registries.keys) appendLine("  \"${type.name}\": ${ref(type)};")
        appendLine("}")
        appendLine()
        appendLine("export type Data<K extends keyof JavaValues> = (typeof Schemas)[K][\"Type\"];")
        appendLine()
        appendLine("/** How a class's values become data: their string, their constant name, or their key in the registry its `RegistryKey` field names. */")
        appendLine("export type Conversion =")
        appendLine("  | { readonly _tag: \"String\" }")
        appendLine("  | { readonly _tag: \"Constant\" }")
        appendLine("  | { readonly _tag: \"Registry\"; readonly field: string };")
        appendLine()
        appendLine("export const Conversions: { readonly [K in keyof JavaValues]: Conversion } = {")
        appendLine("  \"${uuid.name}\": { _tag: \"String\" },")
        for (type in enums) appendLine("  \"${type.name}\": { _tag: \"Constant\" },")
        for ((type, field) in registries) appendLine("  \"${type.name}\": { _tag: \"Registry\", field: \"$field\" },")
        appendLine("};")
    }

    fun render(): String {
        val packages = sortedMapOf<String, StringBuilder>()
        val done = mutableSetOf<Class<*>>()
        while (true) {
            val next = expanded.firstOrNull { it !in done } ?: break
            done += next
            packages.getOrPut(next.packageName, ::StringBuilder).append(declare(next))
        }
        for (type in opaque - expanded) {
            packages.getOrPut(type.packageName, ::StringBuilder).append(
                "  interface ${simple(type)}${params(type.typeParameters, emptySet())} { readonly __opaque?: \"${type.name}\" }\n",
            )
        }
        roots += packages.keys.map { it.substringBefore('.') }

        return buildString {
            appendLine("// Generated by `generateTypes`. Do not edit.")
            for (root in roots) appendLine("import \$${safe(root)} = ${safe(root)};")
            appendLine("declare namespace java.lang {")
            appendLine("  interface Class<T = any> { readonly __instance?: T; getName(): string; getSimpleName(): string }")
            appendLine("}")
            for ((pkg, body) in packages) {
                appendLine("declare namespace ${pkg.split('.').joinToString(".", transform = ::safe)} {")
                append(body)
                appendLine("}")
            }
            appendLine("interface JavaClasses {")
            for (type in expanded) appendLine("  \"${type.name}\": ${ref(type)}\$static;")
            appendLine("}")
            appendLine("interface JavaEvents {")
            for (type in scanned.filter(registrableEvent)) appendLine("  \"${type.name}\": ${ref(type)};")
            appendLine("}")
        }
    }

    private fun simple(type: Class<*>) = type.name.substringAfterLast('.')

    private fun ref(type: Class<*>): String {
        val segments = type.packageName.split('.')
        roots += segments.first()
        return (listOf("\$" + safe(segments.first())) + segments.drop(1).map(::safe) + simple(type)).joinToString(".")
    }

    /** Registers a referenced class: JDK basics get members, everything else outside the jars stays opaque. */
    private fun use(type: Class<*>): String {
        if (type !in expanded) {
            val jdk = type.packageName in jdkPackages || type.name in jdkClasses || Throwable::class.java.isAssignableFrom(type)
            if (jdk && visible(type)) expanded += type else opaque += type
        }
        return ref(type)
    }

    private fun params(variables: Array<out TypeVariable<*>>, scope: Set<String>): String =
        if (variables.isEmpty()) "" else variables.joinToString(", ", "<", ">") { "${safe(it.name)} = any" }

    private fun type(type: Type, scope: Set<String>): String = when (type) {
        is Class<*> -> when {
            type == Void.TYPE || type == Void::class.java -> "void"
            type == Boolean::class.javaPrimitiveType || type == java.lang.Boolean::class.java -> "boolean"
            type == Char::class.javaPrimitiveType || type == java.lang.Character::class.java -> "string"
            type.isPrimitive || Number::class.java.isAssignableFrom(type) && type.packageName == "java.lang" -> "number"
            type == String::class.java || type == CharSequence::class.java -> "string"
            type == Any::class.java -> "any"
            type == Class::class.java -> "\$java.lang.Class<any>".also { roots += "java" }
            type.isArray -> "JavaArray<${type(type.componentType, scope)}>"
            else -> use(type)
        }
        is ParameterizedType -> {
            val raw = type.rawType as Class<*>
            if (raw == Class::class.java) "\$java.lang.Class<${type(type.actualTypeArguments[0], scope)}>".also { roots += "java" }
            else "${type(raw, scope)}<${type.actualTypeArguments.joinToString(", ") { type(it, scope) }}>"
        }
        is TypeVariable<*> -> if (type.name in scope) safe(type.name) else "any"
        is WildcardType -> type.lowerBounds.firstOrNull()?.let { type(it, scope) }
            ?: type.upperBounds.firstOrNull()?.takeIf { it != Any::class.java }?.let { type(it, scope) } ?: "any"
        is GenericArrayType -> "JavaArray<${type(type.genericComponentType, scope)}>"
        else -> "any"
    }

    private fun nullable(vararg sources: AnnotatedElement?): Boolean = sources.any { source ->
        source?.annotations?.any { it.annotationClass.java.simpleName == "Nullable" } == true
    }

    private fun functional(type: Class<*>): Boolean = type.isInterface && type.methods.count {
        Modifier.isAbstract(it.modifiers) && runCatching { Any::class.java.getMethod(it.name, *it.parameterTypes) }.isFailure
    } == 1

    private fun parameterList(executable: Executable, scope: Set<String>): String {
        val names = mutableSetOf<String>()
        val generic = executable.genericParameterTypes.takeIf { it.size == executable.parameterCount } ?: executable.parameterTypes
        return executable.parameters.mapIndexed { index, parameter ->
            val raw = parameter.type
            val base = when {
                parameter.isNamePresent -> parameter.name
                raw.isPrimitive || raw == String::class.java || raw.isArray -> "arg$index"
                raw == Any::class.java -> "value"
                else -> simple(raw).substringAfterLast('$').replaceFirstChar(Char::lowercaseChar)
            }
            var name = safe(base)
            if (!names.add(name)) name = "$name$index".also(names::add)
            val varArgs = executable.isVarArgs && index == executable.parameterCount - 1
            val declared = if (varArgs) (generic[index] as? GenericArrayType)?.genericComponentType ?: raw.componentType else generic[index]
            var rendered = type(declared, scope)
            val element = if (varArgs) raw.componentType else raw
            if (functional(element)) rendered = "$rendered | ((...args: any[]) => any)"
            if (nulls.parameter(executable, index) || nullable(parameter, executable.annotatedParameterTypes.getOrNull(index))) rendered = "$rendered | null"
            if (varArgs) "...$name: ($rendered)[]" else "$name: $rendered"
        }.joinToString(", ")
    }

    private fun returns(method: Method, scope: Set<String>): String {
        val rendered = type(method.genericReturnType, scope)
        val result = if (rendered != "void" && rendered != "any" && (nulls.returns(method) || nullable(method, method.annotatedReturnType))) "$rendered | null" else rendered
        return effects(method, method.returnType, result)
    }

    /**
     * Marks what a call obliges its caller to handle, so TypeScript enforces it: `Throws<A, E>` for the
     * checked exceptions it declares, `Resource<A>` for an `AutoCloseable` it hands over. The SDK's
     * `Jvm.attempt` and `Jvm.acquire` unwrap them into Effects with a typed error and a scoped release.
     */
    private fun effects(executable: Executable, returned: Class<*>, rendered: String): String {
        val checked = checkedExceptions(executable)
        var marked = rendered
        if (mustClose(executable, returned, checked.isNotEmpty())) marked = "Resource<$marked>"
        if (checked.isNotEmpty()) marked = "Throws<$marked, ${checked.joinToString(" | ") { type(it, emptySet()) }}>"
        return marked
    }

    /**
     * A method with obligations takes `this: Guarded`, so calling it directly does not compile, even as a
     * statement whose result TypeScript would never check. `Jvm.attempt` and `Jvm.acquire` hand out the
     * guarded receiver. Constructors have no `this`; their marked result is unusable until unwrapped.
     */
    private fun guarded(method: Method, parameters: String): String {
        val checked = checkedExceptions(method)
        if (checked.isEmpty() && !mustClose(method, method.returnType, false)) return parameters
        return if (parameters.isEmpty()) "this: Guarded" else "this: Guarded, $parameters"
    }

    private fun checkedExceptions(executable: Executable): List<Class<*>> = executable.exceptionTypes
        .filter { !RuntimeException::class.java.isAssignableFrom(it) && !Error::class.java.isAssignableFrom(it) }
        .distinct()
        .sortedBy { it.name }

    /**
     * Whether the caller owns the returned `AutoCloseable` and must close it. Marked only where ownership is
     * certain, since closing a shared object (`path.getFileSystem()`, Mojang's record-style `level()`) is a
     * bug: constructors, factories by Java's naming (`new…`, `open…`, `create…`), and IO factories, which
     * declare checked exceptions (`Files.list`). Streams hold resources only when IO backs them.
     */
    private fun mustClose(executable: Executable, returned: Class<*>, throwsChecked: Boolean): Boolean {
        if (!AutoCloseable::class.java.isAssignableFrom(returned)) return false
        if (executable !is Method) return true
        if (java.util.stream.BaseStream::class.java.isAssignableFrom(returned)) return throwsChecked
        return throwsChecked || factory.matches(executable.name)
    }

    private val factory = Regex("^(new|open|create)([A-Z].*)?$")

    private fun deprecated(element: AnnotatedElement) =
        if (element.isAnnotationPresent(java.lang.Deprecated::class.java)) "    /** @deprecated */\n" else ""

    private fun usable(method: Method) = Modifier.isPublic(method.modifiers) && !method.isSynthetic && !method.isBridge

    private fun declare(type: Class<*>): String {
        val classScope = type.typeParameters.map { it.name }.toSet()
        val name = simple(type)
        val out = StringBuilder()

        val supertypes = (listOfNotNull(type.genericSuperclass?.takeIf { it != Any::class.java }) + type.genericInterfaces)
            .map { type(it, classScope) }.filter { it != "any" }.toMutableList()
        if (type.name == "java.lang.Iterable") supertypes += "globalThis.Iterable<T>"
        val extends = if (supertypes.isEmpty()) "" else " extends ${supertypes.joinToString(", ")}"
        out.append(deprecated(type)).append("  interface $name${params(type.typeParameters, emptySet())}$extends {\n")
        if (type.name == "java.util.List") out.append("    readonly [index: number]: E;\n    readonly length: number;\n")

        // Reflection returns members in no fixed order; sort every list so the output is the same on every run.
        for (field in type.fields.filter { !Modifier.isStatic(it.modifiers) && it.declaringClass == type }.sortedBy { it.name }) {
            out.append("    ${field.name}: ${type(field.genericType, classScope)};\n")
        }
        // Java inherits every overload; a TS member hides its base's overloads, so repeat them all.
        val declared = type.declaredMethods.filter { usable(it) && !Modifier.isStatic(it.modifiers) }.map { it.name }.toSortedSet()
        for (methodName in declared) {
            val overloads = type.methods.filter { it.name == methodName && usable(it) && !Modifier.isStatic(it.modifiers) }
                .sortedWith(compareBy<Method>({ signature(it) }, { it.declaringClass != type }, { it.declaringClass.name }))
                .distinctBy { it.parameterTypes.toList() }
            for (method in overloads) {
                val scope = classScope + method.typeParameters.map { it.name }
                out.append(deprecated(method))
                out.append("    $methodName${params(method.typeParameters, scope)}(${guarded(method, parameterList(method, scope))}): ${returns(method, scope)};\n")
            }
        }
        out.append("  }\n")

        out.append("  interface $name\$static {\n")
        out.append("    readonly class: \$java.lang.Class<${ref(type)}>;\n").also { roots += "java" }
        out.append("    [Symbol.hasInstance](value: unknown): value is ${ref(type)};\n")
        if (!type.isInterface && !Modifier.isAbstract(type.modifiers)) {
            for (constructor in type.constructors.sortedBy(::signature)) {
                val generics = params(type.typeParameters, classScope)
                val instance = if (type.typeParameters.isEmpty()) ref(type) else "${ref(type)}<${type.typeParameters.joinToString(", ") { safe(it.name) }}>"
                out.append(deprecated(constructor))
                out.append("    new$generics(${parameterList(constructor, classScope)}): ${effects(constructor, type, instance)};\n")
            }
        }
        for (field in type.fields.filter { Modifier.isStatic(it.modifiers) && it.declaringClass == type }.sortedBy { it.name }) {
            out.append(deprecated(field)).append("    readonly ${field.name}: ${type(field.genericType, emptySet())};\n")
        }
        for (method in type.declaredMethods.filter { usable(it) && Modifier.isStatic(it.modifiers) }.sortedBy(::signature)) {
            val scope = method.typeParameters.map { it.name }.toSet()
            out.append(deprecated(method))
            out.append("    ${method.name}${params(method.typeParameters, scope)}(${guarded(method, parameterList(method, scope))}): ${returns(method, scope)};\n")
        }
        for (nested in type.declaredClasses.filter { visible(it) && Modifier.isStatic(it.modifiers) || it.isInterface && visible(it) }.sortedBy { it.name }) {
            out.append("    readonly ${nested.simpleName}: ${use(nested)}\$static;\n")
        }
        out.append("  }\n")
        return out.toString()
    }
}


/** A method or constructor's name and erased parameter types: a total order for overloads. */
private fun signature(member: Executable) = member.name + member.parameterTypes.joinToString(",", "(", ")") { it.typeName }

/** The package entry: the GraalJS `Java` global, typed against the generated classes. */
private fun renderIndex(declarations: String): String {
    val dollar = '$'
    return """
        |// Generated by `generateTypes`. Do not edit.
        |/// <reference path="./$declarations" />
        |
        |/**
        | * The receiver inside `Jvm.attempt` and `Jvm.acquire` from the SDK: methods that declare checked
        | * exceptions or hand over a resource can only be called on it.
        | */
        |interface Guarded { readonly "~minekube/guarded": true }
        |
        |/** A Java call that declares the checked exceptions `E`. `Jvm.attempt` from the SDK makes it an Effect that fails with them. */
        |interface Throws<A, E> { readonly "~minekube/throws": { readonly value: A; readonly error: E } }
        |
        |/** An `AutoCloseable` the caller must close. `Jvm.acquire` from the SDK closes it with the Effect's Scope. */
        |interface Resource<A> { readonly "~minekube/resource": A }
        |
        |/** A Java array as GraalJS exposes it: indexable, with `length`, and iterable. */
        |type JavaArray<T> = { readonly length: number; [index: number]: T } & Iterable<T>;
        |
        |/** The GraalJS `Java` global, typed against the generated classes. */
        |declare const Java: {
        |  /** Loads a class by binary name, such as `java.util.Map${dollar}Entry`, for its static members and constructors. */
        |  type<const K extends keyof JavaClasses>(className: K): JavaClasses[K];
        |  /** Creates a class that extends or implements `types`, with JS functions for its methods. */
        |  extend(...types: ReadonlyArray<{ readonly class: unknown } | Record<string, (...args: any[]) => any>>): new (...args: any[]) => any;
        |  /** Copies a Java collection or array into a JS array. */
        |  from<T>(javaValue: Iterable<T> | JavaArray<T>): T[];
        |  /** Copies a JS array into a Java array or collection of `className`. */
        |  to(jsValue: ReadonlyArray<unknown>, className?: string): any;
        |};
        |""".trimMargin()
}
