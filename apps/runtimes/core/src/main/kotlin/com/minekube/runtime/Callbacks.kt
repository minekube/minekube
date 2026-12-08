package com.minekube.runtime

import org.graalvm.polyglot.Context
import org.graalvm.polyglot.HostAccess
import org.graalvm.polyglot.Value
import java.lang.reflect.InvocationHandler
import java.lang.reflect.Method
import java.lang.reflect.Modifier
import java.lang.reflect.Proxy
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionStage
import java.util.concurrent.ConcurrentHashMap

/**
 * Keeps every JS function or object that Java receives as an interface implementation (a `Runnable`
 * for an async task, a `BiConsumer` for a future, a Brigadier `Command`) on the bundle thread, since a
 * JS context runs on one thread at a time. A call on the bundle thread runs right away. A call from
 * another thread without a result is queued onto the bundle thread and returns at once, and so does one
 * whose result is a future, with a future of what the JS returns; any other call with a result runs there
 * and waits for it, up to a second. A call without a result through an interface the platform waits for
 * (`Platform.waitsFor`: Minestom's own, such as its chunk `Generator`) waits until it ran (`Host.await`).
 * The interfaces are the ones `generateTypes` listed for the platform's API in `minekube/interfaces.txt`.
 */
internal class Callbacks(loader: ClassLoader) {
    private val hosts = ConcurrentHashMap<Context, Host>()

    /** Development access: the platform's whole public API, as a plugin or mod sees it, with calls back into JS kept on the bundle thread. */
    val access: HostAccess = HostAccess.newBuilder(HostAccess.ALL)
        // JS has one number type. Accept it wherever the API takes a float, as Java source would with a cast.
        .targetTypeMapping(Number::class.java, Float::class.javaObjectType, { it is Double || it is Int || it is Long }) { it.toFloat() }
        .apply { for (type in interfaces(loader)) implementWithJs(type) }
        .build()

    fun register(context: Context, host: Host) {
        hosts[context] = host
    }

    fun forget(context: Context) {
        hosts.remove(context)
    }

    private fun <T : Any> HostAccess.Builder.implementWithJs(type: Class<T>) {
        targetTypeMapping(Value::class.java, type, { !it.isHostObject && (it.canExecute() || it.hasMembers()) }) { value ->
            val host = checkNotNull(hosts[value.context]) { "No bundle owns this context" }
            type.cast(Proxy.newProxyInstance(type.classLoader, arrayOf(type), Implementation(type, value, host)))
        }
    }

    private companion object {
        fun interfaces(loader: ClassLoader): List<Class<Any>> {
            val listed = Callbacks::class.java.getResourceAsStream("/minekube/interfaces.txt")?.bufferedReader()?.use { it.readLines() }
                ?: error("minekube/interfaces.txt is missing from the runtime jar")
            // Listed from the newest API: a class an older server lacks is skipped.
            @Suppress("UNCHECKED_CAST")
            return listed.filter { it.isNotBlank() && !it.startsWith("#") }
                .mapNotNull { runCatching { Class.forName(it, false, loader) as Class<Any> }.getOrNull() }
        }
    }
}

/**
 * A JS function or object behind a Java interface: the function serves every abstract method, an object its
 * members and, where it has none, the interface's default methods. The value is only touched on the bundle
 * thread: whether it is a function is known from the conversion, which runs there.
 */
private class Implementation(private val type: Class<*>, private val value: Value, private val host: Host) : InvocationHandler {
    private val function = value.canExecute()

    override fun invoke(proxy: Any, method: Method, args: Array<out Any?>?): Any? {
        val arguments = args ?: emptyArray()
        if (method.declaringClass == Any::class.java) return when (method.name) {
            "equals" -> proxy === arguments[0]
            "hashCode" -> System.identityHashCode(proxy)
            else -> "${type.name} implemented by ${host.id}"
        }
        val abstract = Modifier.isAbstract(method.modifiers)
        if (function && !abstract) return InvocationHandler.invokeDefault(proxy, method, *arguments)
        val returns = { result: Value -> if (method.returnType == Void.TYPE) null else result.`as`(method.returnType) }
        val call = {
            when {
                function -> returns(value.execute(*arguments))
                value.hasMember(method.name) -> returns(value.invokeMember(method.name, *arguments))
                !abstract -> InvocationHandler.invokeDefault(proxy, method, *arguments)
                else -> throw UnsupportedOperationException("${host.id} does not implement ${type.simpleName}.${method.name}")
            }
        }
        val label = "${type.simpleName}.${method.name}"
        return when {
            host.isBundleThread() -> call()
            method.returnType == Void.TYPE && !host.waitsFor(type) -> host.queue(label) { call() }.let { null }
            method.returnType == Void.TYPE -> host.awaitCall(label) { call() }.let { null }
            returnsFuture(method) -> later(label, call)
            else -> host.call(label, call)
        }
    }

    /**
     * Queues [call] like a call without a result and returns a future of its result at once: a method whose
     * result is a future promises nothing sooner, so its caller (a `WebSocket.Listener`'s connection, say)
     * goes on instead of waiting for the bundle thread. A future the JS returns completes it in turn.
     */
    private fun later(label: String, call: () -> Any?): CompletableFuture<Any?> {
        val result = CompletableFuture<Any?>()
        host.later {
            if (!host.active) result.cancel(false)
            else host.queue(label) {
                try {
                    when (val value = call()) {
                        is CompletionStage<*> -> value.whenComplete { done, failure ->
                            if (failure == null) result.complete(done) else result.completeExceptionally(failure)
                        }
                        else -> result.complete(value)
                    }
                } catch (failure: Throwable) {
                    result.completeExceptionally(failure)
                    throw failure
                }
            }
        }
        return result
    }

    /** `CompletionStage`, `Future` and `CompletableFuture`: results a `CompletableFuture` can stand for. */
    private fun returnsFuture(method: Method) =
        method.returnType != Any::class.java && method.returnType.isAssignableFrom(CompletableFuture::class.java)
}
