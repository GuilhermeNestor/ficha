package com.example.ficha_treino

import android.content.Intent
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel

class MainActivity : FlutterActivity() {
    // Canal "fp/tailscale": só abre o app do Tailscale (allowlist de UM pacote). Nada de abrir
    // pacote arbitrário vindo do Dart. Visibilidade do pacote declarada em <queries> no manifest.
    private val pacotesPermitidos = setOf("com.tailscale.ipn")

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "fp/tailscale")
            .setMethodCallHandler { call, result ->
                if (call.method != "abrir") {
                    result.notImplemented()
                    return@setMethodCallHandler
                }
                val pacote = call.argument<String>("pacote")
                if (pacote == null || pacote !in pacotesPermitidos) {
                    result.success(false)
                    return@setMethodCallHandler
                }
                val intent = packageManager.getLaunchIntentForPackage(pacote)
                if (intent == null) {
                    result.success(false)
                } else {
                    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    try {
                        startActivity(intent)
                        result.success(true)
                    } catch (e: Exception) {
                        result.success(false)
                    }
                }
            }
    }
}
