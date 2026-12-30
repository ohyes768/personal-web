package cn.duomi77.clipboardsync.storage

import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.KeyStore
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

data class Settings(
    val serverUrl: String = "",
    val phoneToken: String = "",
    val ntfyUrl: String = "",
    val ntfyTopic: String = "",
    val ntfyToken: String = "",
    val notifyTopic: String = "",
) {
    /** Phone-side sync works without ntfy; background streaming additionally requires ntfy fields. */
    val isComplete: Boolean
        get() = serverUrl.isNotBlank() && phoneToken.isNotBlank()

    /** Non-blank unique ntfy topics subscribed over the single persistent stream. */
    val subscribedTopics: List<String>
        get() = listOf(ntfyTopic.trim(), notifyTopic.trim()).filter { it.isNotEmpty() }.distinct()

    val hasNotifyTopic: Boolean
        get() = notifyTopic.trim().isNotEmpty()

    companion object {
        val EMPTY = Settings()
    }
}

interface CredentialStore {
    fun load(): Settings
    fun save(settings: Settings)
    fun clear()
}

/** Symmetric envelope for secrets at rest. Implementations must be authenticated (GCM). */
interface SecretCipher {
    fun encrypt(plain: ByteArray): String
    fun decrypt(encoded: String): ByteArray
}

class AesGcmCipher(private val key: SecretKey) : SecretCipher {
    override fun encrypt(plain: ByteArray): String {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key)
        val iv = cipher.iv
        val sealed = cipher.doFinal(plain)
        return Base64.getEncoder().encodeToString(iv + sealed)
    }

    override fun decrypt(encoded: String): ByteArray {
        val blob = Base64.getDecoder().decode(encoded)
        require(blob.size > IV_BYTES) { "ciphertext too short" }
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, blob, 0, IV_BYTES))
        return cipher.doFinal(blob, IV_BYTES, blob.size - IV_BYTES)
    }

    companion object {
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val IV_BYTES = 12
        private const val TAG_BITS = 128

        /** Non-Keystore key for JVM tests only. */
        fun randomKey(): SecretKey =
            KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
    }
}

/**
 * Stores tokens encrypted with a non-exportable Android Keystore key. The preferences file is
 * additionally excluded from cloud backup and device transfer (see res/xml backup rules).
 */
class KeystoreCredentialStore(
    context: Context,
    private val prefs: SharedPreferences =
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE),
    private val cipher: SecretCipher = AesGcmCipher(keystoreKey()),
) : CredentialStore {

    override fun load(): Settings {
        val tokens = tokens()
        fun field(i: Int) = tokens.getOrNull(i).orEmpty()
        return Settings(
            serverUrl = prefs.getString(KEY_SERVER_URL, null).orEmpty(),
            phoneToken = field(0),
            ntfyUrl = prefs.getString(KEY_NTFY_URL, null).orEmpty(),
            ntfyTopic = prefs.getString(KEY_NTFY_TOPIC, null).orEmpty(),
            ntfyToken = field(1),
            notifyTopic = prefs.getString(KEY_NOTIFY_TOPIC, null).orEmpty(),
        )
    }

    override fun save(settings: Settings) {
        prefs.edit()
            .putString(KEY_SERVER_URL, settings.serverUrl.trim())
            .putString(KEY_NTFY_URL, settings.ntfyUrl.trim())
            .putString(KEY_NTFY_TOPIC, settings.ntfyTopic.trim())
            .putString(KEY_NOTIFY_TOPIC, settings.notifyTopic.trim())
            .putString(
                KEY_TOKENS,
                cipher.encrypt("${settings.phoneToken.trim()}\n${settings.ntfyToken.trim()}".toByteArray(Charsets.UTF_8)),
            )
            .apply()
    }

    override fun clear() {
        prefs.edit().clear().apply()
    }

    /** Decrypts the token envelope; any failure yields an empty list so the UI asks for re-entry. */
    private fun tokens(): List<String> {
        val encoded = prefs.getString(KEY_TOKENS, null) ?: return emptyList()
        return try {
            String(cipher.decrypt(encoded), Charsets.UTF_8).split('\n')
        } catch (e: Exception) {
            emptyList()
        }
    }

    companion object {
        const val PREFS_NAME = "clipboard_sync_creds"
        private const val KEY_SERVER_URL = "server_url"
        private const val KEY_NTFY_URL = "ntfy_url"
        private const val KEY_NTFY_TOPIC = "ntfy_topic"
        private const val KEY_NOTIFY_TOPIC = "notify_topic"
        private const val KEY_TOKENS = "tokens"
        private const val KEYSTORE = "AndroidKeyStore"
        private const val ALIAS = "clipboard_sync_master"

        fun keystoreKey(): SecretKey {
            val keyStore = KeyStore.getInstance(KEYSTORE).apply { load(null) }
            (keyStore.getKey(ALIAS, null) as? SecretKey)?.let { return it }
            val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
            generator.init(
                KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256)
                    .build(),
            )
            return generator.generateKey()
        }
    }
}
