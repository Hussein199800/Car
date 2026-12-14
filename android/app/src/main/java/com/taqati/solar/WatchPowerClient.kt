package com.taqati.solar

import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/** نسخة Kotlin من src/api.js لاستخدامها في المراقبة بالخلفية. يجب أن تبقى مطابقة لها في التوقيع. */

data class Session(
    val profile: String,
    val usr: String,
    val pwdHash: String,
    var token: String,
    var secret: String,
    var expire: Long,
) {
    fun toJson(): String = JSONObject()
        .put("profile", profile).put("usr", usr).put("pwdHash", pwdHash)
        .put("token", token).put("secret", secret).put("expire", expire)
        .toString()

    companion object {
        fun fromJson(json: String?): Session? = try {
            val o = JSONObject(json ?: return null)
            Session(
                o.optString("profile", "dess"), o.getString("usr"), o.getString("pwdHash"),
                o.optString("token"), o.optString("secret"), o.optLong("expire"),
            )
        } catch (e: Exception) {
            null
        }
    }
}

data class Device(val pn: String, val sn: String, val devcode: String, val devaddr: String)

data class Point(val title: String, val value: String)

class ApiException(message: String, val code: Int? = null) : Exception(message)

fun interface HttpGet {
    fun get(url: String): String
}

object DefaultHttp : HttpGet {
    override fun get(url: String): String {
        val conn = URL(url).openConnection() as HttpURLConnection
        conn.connectTimeout = 20_000
        conn.readTimeout = 20_000
        conn.instanceFollowRedirects = false
        try {
            if (conn.responseCode != 200) throw ApiException("رد غير متوقع من الخادم (HTTP ${conn.responseCode})")
            return conn.inputStream.bufferedReader().use { it.readText() }
        } finally {
            conn.disconnect()
        }
    }
}

class WatchPowerClient(
    var session: Session,
    private val http: HttpGet = DefaultHttp,
    private val now: () -> Long = System::currentTimeMillis,
) {
    private data class Profile(val base: String, val authAction: String, val source: String)

    private val profiles = mapOf(
        "dess" to Profile("https://api.dessmonitor.com/public/", "authSource", "1"),
        "shine" to Profile("https://ios.shinemonitor.com/public/", "auth", "0"),
    )
    private val profile get() = profiles[session.profile] ?: profiles.getValue("dess")

    /** صحيح إذا جُدِّد الرمز أثناء الطلبات، ليُحفظ في التخزين المشفّر. */
    var sessionChanged = false
        private set

    fun authenticate() {
        session.token = ""
        session.secret = ""
        val res = request(
            profile.authAction,
            linkedMapOf(
                "usr" to session.usr, "company-key" to COMPANY_KEY, "source" to profile.source,
                "_app_client_" to "android", "_app_id_" to BuildConfig.APPLICATION_ID, "_app_version_" to BuildConfig.VERSION_NAME,
            ),
            retry = false,
        )
        val dat = res.optJSONObject("dat") ?: throw ApiException("استجابة دخول غير صالحة", -1)
        session.token = dat.optString("token")
        session.secret = dat.optString("secret")
        if (session.token.isEmpty() || session.secret.isEmpty()) throw ApiException("استجابة دخول غير صالحة", -1)
        session.expire = now() + dat.optLong("expire", 3600) * 1000
        sessionChanged = true
    }

    fun request(action: String, params: Map<String, String>, retry: Boolean = true): JSONObject {
        val isAuth = action == profile.authAction
        if (!isAuth && (session.token.isEmpty() || now() > session.expire - 120_000)) authenticate()
        val salt = now().toString()
        val actionStr = buildActionString(action, params)
        val sign = if (isAuth) sha1(salt + session.pwdHash + actionStr) else sha1(salt + session.secret + session.token + actionStr)
        val url = buildString {
            append(profile.base).append("?sign=").append(sign).append("&salt=").append(salt)
            if (!isAuth) append("&token=").append(quotePlus(session.token))
            append(actionStr)
        }
        val body = try {
            http.get(url)
        } catch (e: ApiException) {
            throw e
        } catch (e: Exception) {
            throw ApiException("تعذّر الاتصال بالخادم")
        }
        val json = try {
            JSONObject(body)
        } catch (e: Exception) {
            throw ApiException("استجابة غير صالحة من الخادم")
        }
        val err = json.optInt("err", 0)
        if (err != 0) {
            val desc = json.optString("desc")
            if (!isAuth && retry && Regex("TOKEN|AUTH|SIGN|VERIF").containsMatchIn(desc)) {
                authenticate()
                return request(action, params, retry = false)
            }
            throw ApiException(desc.ifEmpty { "خطأ $err" }, err)
        }
        return json
    }

    // لا تتغيّر الجلسة ولا مسار الأوامر. المراقبة فقط تجرّب صيغة اللغة الثانية.
    fun monitorData(dev: Device): List<Point> = try {
        lastData(dev, context = session.profile == "dess")
    } catch (e: ApiException) {
        if (session.profile != "dess" || e.message?.startsWith("ERR_SYSTEM_EXCEPTION") != true) throw e
        lastData(dev, "en").also { points ->
            val serial = points.firstOrNull { it.title.trim().equals("SN", true) }?.value?.trim()
            if (!serial.isNullOrEmpty() && serial != dev.sn) throw ApiException("الرقم التسلسلي غير مطابق")
        }
    }

    fun monitorSnapshot(dev: Device, cfg: MonitorConfig, clock: JSONObject?): Snapshot? {
        try {
            val points = monitorData(dev)
            return if (points.isEmpty()) null else AlertEvaluator.snapshot(points)
        } catch (e: ApiException) {
            if (clock == null || session.profile != "dess" || e.message?.startsWith("ERR_SYSTEM_EXCEPTION") != true) throw e
            val data = request("querySPDeviceLastData", contextualParams(dev, "en_US")).optJSONObject("dat") ?: throw e
            return GroupedReading.parse(data, dev.sn, clock, cfg, now())
        }
    }

    private fun contextualParams(dev: Device, language: String) =
        linkedMapOf("i18n" to language) + devParams(dev) + linkedMapOf(
            "source" to profile.source, "_app_client_" to "android",
            "_app_id_" to BuildConfig.APPLICATION_ID, "_app_version_" to BuildConfig.VERSION_NAME,
        )

    fun lastData(dev: Device, language: String = "en_US", context: Boolean = false): List<Point> {
        val res = request(
            "queryDeviceLastData",
            if (context) contextualParams(dev, language) else devParams(dev) + ("i18n" to language),
        )
        val arr = res.optJSONArray("dat") ?: res.optJSONObject("dat")?.optJSONArray("data") ?: return emptyList()
        return (0 until arr.length()).mapNotNull { i ->
            val o = arr.optJSONObject(i) ?: return@mapNotNull null
            Point(o.optString("title"), o.optString("val"))
        }
    }

    private fun devParams(dev: Device) = linkedMapOf("pn" to dev.pn, "devcode" to dev.devcode, "devaddr" to dev.devaddr, "sn" to dev.sn)

    /** القيمة الحالية لإعداد من الجهاز؛ وإن رفض الجهاز قراءته منفرداً نبحث عنه في قائمة كل الإعدادات */
    fun ctrlValue(dev: Device, id: String): String? {
        val direct = try {
            request("queryDeviceCtrlValue", devParams(dev) + linkedMapOf("id" to id, "i18n" to "en_US", "source" to profile.source))
                .optJSONObject("dat")?.optString("val")
        } catch (e: ApiException) {
            if (e.code == null) throw e
            null
        }
        if (!direct.isNullOrBlank() && !direct.trim().all { it == '-' }) return direct
        val list = request("queryDeviceParsEs", devParams(dev) + linkedMapOf("i18n" to "en_US", "source" to profile.source))
            .optJSONObject("dat")?.optJSONArray("parameter") ?: return null
        for (i in 0 until list.length()) {
            val o = list.optJSONObject(i) ?: continue
            if (o.optString("par") == id) return o.optString("val").takeIf { it.isNotBlank() && !it.trim().all { c -> c == '-' } }
        }
        return null
    }

    /** يرسل قيمة إعداد للجهاز. نجاح الطلب لا يعني تطبيقه؛ المتصل يتحقق بقراءة القيمة بعده */
    fun setCtrl(dev: Device, id: String, value: String) {
        request("ctrlDevice", devParams(dev) + linkedMapOf("id" to id, "val" to value, "i18n" to "en_US", "source" to profile.source))
    }

    companion object {
        const val COMPANY_KEY = "bnrl_frRFjEz8Mkn"

        fun sha1(text: String): String =
            MessageDigest.getInstance("SHA-1").digest(text.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }

        /** مطابق لـ quote_plus في بايثون ولـ quotePlus في api.js: يبقي الحروف والأرقام و -_.~ */
        fun quotePlus(value: String): String = buildString {
            for (b in value.toByteArray(Charsets.UTF_8)) {
                val c = b.toInt() and 0xff
                when {
                    c in 'a'.code..'z'.code || c in 'A'.code..'Z'.code || c in '0'.code..'9'.code || c in "-_.~".map { it.code } -> append(c.toChar())
                    c == ' '.code -> append('+')
                    else -> append('%').append("%02X".format(c))
                }
            }
        }

        fun buildActionString(action: String, params: Map<String, String>): String =
            "&action=$action" + params.entries.joinToString("") { "&${it.key}=${quotePlus(it.value)}" }
    }
}
