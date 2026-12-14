plugins {
    id("com.android.application")
    // The Flutter Gradle Plugin must be applied after the Android and Kotlin Gradle plugins.
    id("dev.flutter.flutter-gradle-plugin")
}

android {
    namespace = "com.example.ficha_treino"
    compileSdk = flutter.compileSdkVersion
    ndkVersion = flutter.ndkVersion

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    defaultConfig {
        // TODO: Specify your own unique Application ID (https://developer.android.com/studio/build/application-id.html).
        applicationId = "com.example.ficha_treino"
        // You can update the following values to match your application needs.
        // For more information, see: https://flutter.dev/to/review-gradle-config.
        minSdk = flutter.minSdkVersion
        targetSdk = flutter.targetSdkVersion
        // Uses the version code from pubspec.yaml. When using split APKs, 1000 * ABI_VERSION
        // is added automatically by Flutter. (https://developer.android.com/studio/build/configure-apk-splits#configure-APK-versions)
        // You can force using the value of versionCode by specifying the `-P force-version-code-ignoring-abi=true`
        // flag during build.
        versionCode = flutter.versionCode
        versionName = flutter.versionName
    }

    // Assinatura de release: crie android/key.properties (fora do git) com
    // storeFile, storePassword, keyAlias e keyPassword, e guarde o .jks com
    // backup. A MESMA chave deve assinar todas as versões: trocar de chave
    // obriga a desinstalar, e desinstalar apaga o banco do celular.
    // Sem key.properties o build de release FALHA, para nunca sair um APK
    // assinado com a chave de debug por engano. Para um teste rápido:
    //   flutter build apk --release -PassinaturaDebug=true
    val chaves = java.util.Properties()
    val arquivoChaves = rootProject.file("key.properties")
    if (arquivoChaves.exists()) arquivoChaves.inputStream().use { chaves.load(it) }
    val permitirDebug = project.findProperty("assinaturaDebug") == "true"

    signingConfigs {
        if (arquivoChaves.exists()) {
            create("release") {
                for (campo in listOf("storeFile", "storePassword", "keyAlias", "keyPassword")) {
                    require(!chaves.getProperty(campo).isNullOrBlank()) {
                        "key.properties sem o campo $campo"
                    }
                }
                storeFile = file(chaves.getProperty("storeFile"))
                storePassword = chaves.getProperty("storePassword")
                keyAlias = chaves.getProperty("keyAlias")
                keyPassword = chaves.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        release {
            signingConfig = when {
                arquivoChaves.exists() -> signingConfigs.getByName("release")
                permitirDebug -> signingConfigs.getByName("debug")
                else -> null
            }
        }
    }
}

gradle.taskGraph.whenReady {
    val pedeRelease = allTasks.any { it.name.contains("Release") && it.project == project }
    if (pedeRelease && !rootProject.file("key.properties").exists() &&
        project.findProperty("assinaturaDebug") != "true") {
        throw GradleException(
            "Falta android/key.properties com a chave definitiva. " +
            "Veja docs/PROJETO.md (Assinatura). Para teste: -PassinaturaDebug=true"
        )
    }
}

kotlin {
    compilerOptions {
        jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17
    }
}

flutter {
    source = "../.."
}
