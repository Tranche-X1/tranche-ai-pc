package com.tranche.ai;

import com.google.ai.edge.litertlm.Backend;
import com.google.ai.edge.litertlm.Contents;
import com.google.ai.edge.litertlm.Conversation;
import com.google.ai.edge.litertlm.ConversationConfig;
import com.google.ai.edge.litertlm.Engine;
import com.google.ai.edge.litertlm.EngineConfig;
import com.google.ai.edge.litertlm.LogSeverity;
import com.google.ai.edge.litertlm.Message;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;

public final class LiteRtLmBridge {
    private static final Object LOCK = new Object();
    private static final ScheduledExecutorService IDLE_SCHEDULER = Executors.newSingleThreadScheduledExecutor();
    private static volatile Engine engine = null;
    private static volatile String loadedModelPath = null;
    private static volatile boolean loadedUseGpu = false;
    private static volatile ScheduledFuture<?> idleTask = null;

    private LiteRtLmBridge() {}

    public static String generate(String modelPath, String cacheDir, String systemPrompt, String userPrompt, boolean useGpu) {
        synchronized (LOCK) {
            cancelIdleTimerLocked();
            if (engine == null || loadedModelPath == null || !loadedModelPath.equals(modelPath) || loadedUseGpu != useGpu) {
                closeLocked();
                try {
                    Engine.Companion.setNativeMinLogSeverity(LogSeverity.ERROR);
                } catch (Throwable ignored) {}

                Engine newEngine = null;
                if (useGpu) {
                    try {
                        EngineConfig gpuConfig = new EngineConfig(
                            modelPath,
                            new Backend.GPU(),
                            null,
                            null,
                            null,
                            null,
                            cacheDir
                        );
                        newEngine = new Engine(gpuConfig);
                        newEngine.initialize();
                    } catch (Throwable gpuErr) {
                        if (newEngine != null) {
                            try { newEngine.close(); } catch (Throwable ignored) {}
                            newEngine = null;
                        }
                    }
                }
                if (newEngine == null) {
                    EngineConfig cpuConfig = new EngineConfig(
                        modelPath,
                        new Backend.CPU(),
                        null,
                        null,
                        null,
                        null,
                        cacheDir
                    );
                    newEngine = new Engine(cpuConfig);
                    newEngine.initialize();
                }
                engine = newEngine;
                loadedModelPath = modelPath;
                loadedUseGpu = useGpu;
            }

            Engine activeEngine = engine;
            if (activeEngine == null) {
                throw new IllegalStateException("Moteur LiteRT-LM non initialise.");
            }

            ConversationConfig convConfig = (systemPrompt != null && !systemPrompt.trim().isEmpty())
                ? new ConversationConfig(Contents.Companion.of(systemPrompt))
                : new ConversationConfig();

            try (Conversation conversation = activeEngine.createConversation(convConfig)) {
                Message msg = conversation.sendMessage(userPrompt);
                return msg != null ? msg.toString().trim() : "";
            } finally {
                scheduleIdleUnloadLocked();
            }
        }
    }

    public static void closeEngine() {
        synchronized (LOCK) {
            cancelIdleTimerLocked();
            closeLocked();
        }
    }

    private static void scheduleIdleUnloadLocked() {
        cancelIdleTimerLocked();
        idleTask = IDLE_SCHEDULER.schedule(LiteRtLmBridge::closeEngine, 90, TimeUnit.SECONDS);
    }

    private static void cancelIdleTimerLocked() {
        if (idleTask != null) {
            idleTask.cancel(false);
            idleTask = null;
        }
    }

    private static void closeLocked() {
        if (engine != null) {
            try {
                engine.close();
            } catch (Throwable ignored) {}
            engine = null;
            loadedModelPath = null;
            loadedUseGpu = false;
        }
    }
}
