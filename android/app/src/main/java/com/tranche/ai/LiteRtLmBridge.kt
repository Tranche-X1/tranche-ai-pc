package com.tranche.ai

import com.google.ai.edge.litertlm.Backend
import com.google.ai.edge.litertlm.Contents
import com.google.ai.edge.litertlm.ConversationConfig
import com.google.ai.edge.litertlm.Engine
import com.google.ai.edge.litertlm.EngineConfig
import com.google.ai.edge.litertlm.LogSeverity

object LiteRtLmBridge {
    @Volatile
    private var engine: Engine? = null
    @Volatile
    private var loadedModelPath: String? = null
    private val lock = Any()

    @JvmStatic
    fun generate(modelPath: String, cacheDir: String, systemPrompt: String, userPrompt: String): String {
        synchronized(lock) {
            if (engine == null || loadedModelPath != modelPath) {
                closeLocked()
                try {
                    Engine.setNativeMinLogSeverity(LogSeverity.ERROR)
                } catch (_: Throwable) {
                }
                val config = EngineConfig(
                    modelPath = modelPath,
                    backend = Backend.CPU(),
                    cacheDir = cacheDir
                )
                val newEngine = Engine(config)
                newEngine.initialize()
                engine = newEngine
                loadedModelPath = modelPath
            }
            val activeEngine = engine ?: throw IllegalStateException("Moteur LiteRT-LM non initialise.")
            val convConfig = if (systemPrompt.isNotBlank()) {
                ConversationConfig(systemInstruction = Contents.of(systemPrompt))
            } else {
                ConversationConfig()
            }
            activeEngine.createConversation(convConfig).use { conversation ->
                val msg = conversation.sendMessage(userPrompt)
                return msg.toString().trim()
            }
        }
    }

    @JvmStatic
    fun closeEngine() {
        synchronized(lock) {
            closeLocked()
        }
    }

    private fun closeLocked() {
        try {
            engine?.close()
        } catch (_: Throwable) {
        }
        engine = null
        loadedModelPath = null
    }
}
