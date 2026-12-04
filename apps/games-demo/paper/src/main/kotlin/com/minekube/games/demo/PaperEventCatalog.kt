package com.minekube.games.demo

import org.bukkit.event.Cancellable
import org.bukkit.event.Event
import java.lang.reflect.Method
import java.lang.reflect.Modifier
import java.nio.file.Path
import java.util.jar.JarFile

/** Describes the installed Paper API without registering listeners or invoking event getters. */
internal object PaperEventCatalog {
    private val accessor = Regex("(get|is|has|to)[A-Z][A-Za-z0-9]*")

    fun discover(): Map<String, Class<out Event>> {
        val api = Event::class.java
        val jar = Path.of(api.protectionDomain.codeSource.location.toURI()).toFile()
        return JarFile(jar).use { archive ->
            archive.entries().asSequence()
                .map { it.name }
                .filter { it.endsWith("Event.class") && '$' !in it }
                .map { it.removeSuffix(".class").replace('/', '.') }
                .mapNotNull(::eventClass)
                .associateBy { it.name }.toSortedMap()
        }
    }

    fun getter(type: Class<*>, name: String): Method? =
        type.methods.singleOrNull { it.name == name && isAccessor(it) }

    fun getters(type: Class<*>): List<Method> = type.methods.filter(::isAccessor).sortedBy { it.name }

    fun describe(type: Class<out Event>): Map<String, Any> {
        val getters = getters(type)
        return mapOf(
            "cancellable" to Cancellable::class.java.isAssignableFrom(type),
            "getters" to getters.associate { it.name to it.returnType.typeName },
            "unavailableGetters" to getters.filter { NativeWire.projection(it.returnType) == null }
                .associate { it.name to "Unsupported wire type: ${it.returnType.typeName}" },
        )
    }

    private fun isAccessor(method: Method): Boolean =
        method.parameterCount == 0 && !Modifier.isStatic(method.modifiers) &&
            !method.isBridge && !method.isSynthetic && method.declaringClass != Any::class.java &&
            method.returnType != Void.TYPE && method.name != "getHandlers" && method.name != "getHandlerList" &&
            (accessor.matches(method.name) || (method.name == "size" && Collection::class.java.isAssignableFrom(method.declaringClass)))

    fun eventClass(name: String): Class<out Event>? = try {
        val type = Class.forName(name, false, Event::class.java.classLoader)
        if (Modifier.isAbstract(type.modifiers) || !Event::class.java.isAssignableFrom(type) ||
            !Modifier.isStatic(type.getMethod("getHandlerList").modifiers)
        ) null else type.asSubclass(Event::class.java)
    } catch (_: ReflectiveOperationException) {
        null
    } catch (_: LinkageError) {
        null
    }
}
