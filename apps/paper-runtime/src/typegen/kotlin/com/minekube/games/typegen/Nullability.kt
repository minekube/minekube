package com.minekube.games.typegen

import org.objectweb.asm.AnnotationVisitor
import org.objectweb.asm.ClassReader
import org.objectweb.asm.ClassVisitor
import org.objectweb.asm.MethodVisitor
import org.objectweb.asm.Opcodes
import org.objectweb.asm.Type
import org.objectweb.asm.TypePath
import org.objectweb.asm.TypeReference
import java.lang.reflect.Executable
import java.lang.reflect.Method

/**
 * Reads `@Nullable` from bytecode. Paper's JetBrains annotations have class retention, so
 * reflection cannot see them; JSpecify's type-use form is read the same way.
 */
internal class Nullability(private val loader: ClassLoader) {
    private class Marks(val returns: Boolean, val parameters: Set<Int>)

    private val cache = mutableMapOf<Class<*>, Map<String, Marks>>()

    fun returns(method: Method) = marks(method)?.returns == true

    fun parameter(executable: Executable, index: Int) = marks(executable)?.parameters?.contains(index) == true

    private fun marks(executable: Executable): Marks? {
        val descriptor = when (executable) {
            is Method -> executable.name + Type.getMethodDescriptor(executable)
            else -> "<init>" + Type.getConstructorDescriptor(executable as java.lang.reflect.Constructor<*>)
        }
        return cache.getOrPut(executable.declaringClass) { read(executable.declaringClass) }[descriptor]
    }

    private fun read(type: Class<*>): Map<String, Marks> {
        val bytes = loader.getResourceAsStream(type.name.replace('.', '/') + ".class")?.use { it.readBytes() }
            ?: return emptyMap()
        val result = mutableMapOf<String, Marks>()
        ClassReader(bytes).accept(object : ClassVisitor(Opcodes.ASM9) {
            override fun visitMethod(access: Int, name: String, descriptor: String, signature: String?, exceptions: Array<out String>?): MethodVisitor {
                var returns = false
                val parameters = mutableSetOf<Int>()
                return object : MethodVisitor(Opcodes.ASM9) {
                    override fun visitAnnotation(annotation: String, visible: Boolean): AnnotationVisitor? {
                        if (nullable(annotation)) returns = true
                        return null
                    }

                    override fun visitParameterAnnotation(parameter: Int, annotation: String, visible: Boolean): AnnotationVisitor? {
                        if (nullable(annotation)) parameters += parameter
                        return null
                    }

                    override fun visitTypeAnnotation(typeRef: Int, path: TypePath?, annotation: String, visible: Boolean): AnnotationVisitor? {
                        if (path == null && nullable(annotation)) {
                            val reference = TypeReference(typeRef)
                            when (reference.sort) {
                                TypeReference.METHOD_RETURN -> returns = true
                                TypeReference.METHOD_FORMAL_PARAMETER -> parameters += reference.formalParameterIndex
                            }
                        }
                        return null
                    }

                    override fun visitEnd() {
                        if (returns || parameters.isNotEmpty()) result[name + descriptor] = Marks(returns, parameters)
                    }
                }
            }
        }, ClassReader.SKIP_CODE)
        return result
    }

    private fun nullable(descriptor: String) = descriptor.endsWith("/Nullable;")
}
