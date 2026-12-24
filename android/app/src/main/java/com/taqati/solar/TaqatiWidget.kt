package com.taqati.solar

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.SweepGradient
import android.os.Bundle
import android.text.SpannableString
import android.text.Spanned
import android.text.format.DateFormat
import android.text.style.RelativeSizeSpan
import android.util.TypedValue
import android.view.View
import android.widget.RemoteViews
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/** آخر حالة معروضة في الأداة: من الواجهة وهي مفتوحة، أو من الفحص في الخلفية. */
data class WidgetState(
    val soc: Int?,
    val batW: Int?,
    val loadW: Int?,
    val pvW: Int?,
    val stale: Boolean,
    val at: Long,
    // سعة البطارية بالواط ساعة وحد التفريغ: ترسلهما الواجهة، ويحتفظ بهما الفحص في الخلفية لحساب المدة
    val batWh: Int? = null,
    val cutoff: Int? = null,
) {
    fun revalidated(now: Long, staleMin: Int): WidgetState = copy(
        stale = stale || at <= 0 || now - at < -ControlEngine.FUTURE_TOLERANCE_MS || now - at >= staleMin * 60_000L)

    fun toJson(): String = JSONObject()
        .put("soc", soc ?: JSONObject.NULL).put("batW", batW ?: JSONObject.NULL)
        .put("loadW", loadW ?: JSONObject.NULL).put("pvW", pvW ?: JSONObject.NULL)
        .put("stale", stale).put("at", at)
        .put("batWh", batWh ?: JSONObject.NULL).put("cutoff", cutoff ?: JSONObject.NULL).toString()

    companion object {
        fun fromJson(s: String?): WidgetState? = try {
            val o = JSONObject(s ?: return null)
            fun int(k: String) = if (o.isNull(k)) null else o.optDouble(k).takeIf { !it.isNaN() }?.toInt()
            WidgetState(int("soc"), int("batW"), int("loadW"), int("pvW"), o.optBoolean("stale"), o.optLong("at"), int("batWh"), int("cutoff"))
        } catch (e: Exception) {
            null
        }
    }
}

/** نصوص الأداة: منطق نقي يُختبر باختبارات JVM. الأرقام دائماً 0-9 كباقي التطبيق. */
object WidgetText {
    private val HOURS = listOf("ساعة", "ساعتين", "ساعات", "ساعة")

    fun watts(w: Int?): String = when {
        w == null -> "—"
        kotlin.math.abs(w) >= 1000 -> String.format(Locale.US, "%.1f ك.واط", w / 1000.0)
        else -> "$w واط"
    }

    fun battery(s: WidgetState): String = when {
        s.stale -> "آخر قيمة مسجّلة"
        s.batW == null -> "البطارية"
        s.batW > 10 -> "تشحن ${watts(s.batW)}"
        s.batW < -10 -> "تُفرّغ ${watts(-s.batW)}"
        else -> "مستقرة"
    }

    /** مدة تقريبية: دقائق مقرّبة لأقل من ساعة، ثم ساعات كاملة */
    fun duration(hours: Double): String = when {
        hours < 0.95 -> "${maxOf(5, Math.round(hours * 12).toInt() * 5)} دقيقة".replace(Regex("^(5|10) دقيقة$"), "$1 دقائق")
        hours > 48 -> "يومين وأكثر"
        else -> AlertEvaluator.countAr(Math.round(hours), HOURS)
    }

    /** العنوان: أهم ما يُسأل عنه، بنفس حساب eta في main.js */
    fun headline(s: WidgetState): String {
        val soc = s.soc
        val wh = s.batWh?.takeIf { it > 0 }
        return when {
            s.stale -> "غير متصل"
            soc == null || s.batW == null -> "البطارية"
            s.batW < -10 -> {
                val left = soc - (s.cutoff ?: 20)
                when {
                    left <= 0 -> "بلغت حد التفريغ"
                    wh == null -> "البطارية تُفرّغ"
                    else -> "تكفي نحو ${duration(left / 100.0 * wh / -s.batW)}"
                }
            }
            soc >= 99 -> "البطارية ممتلئة"
            s.batW > 10 -> if (wh == null) "البطارية تشحن" else "تمتلئ خلال ${duration((100 - soc) / 100.0 * wh / s.batW)}"
            else -> "البطارية مستقرة"
        }
    }

    fun clock(at: Long, h24: Boolean): String {
        val d = Date(at)
        if (h24) return SimpleDateFormat("HH:mm", Locale.US).format(d)
        val pm = SimpleDateFormat("H", Locale.US).format(d).toInt() >= 12
        return SimpleDateFormat("h:mm", Locale.US).format(d) + if (pm) " م" else " ص"
    }

    /** السطر الثاني: ما تفعله البطارية ووقت القراءة. الوقت المجهول لا يُعرض كساعة حقيقية */
    fun detail(s: WidgetState, h24: Boolean): String {
        val read = if (s.at <= 0) "وقت القراءة غير معروف" else clock(s.at, h24)
        return if (s.stale) (if (s.at <= 0) read else "آخر قراءة $read") else "${battery(s)} · $read"
    }
}

/** ما يتسع له مقاس الأداة (dp). منطق نقي يُختبر باختبارات JVM. */
data class WidgetFit(val wide: Boolean, val showDetail: Boolean, val showPv: Boolean, val ringDp: Int) {
    companion object {
        fun of(w: Int, h: Int): WidgetFit {
            val wide = w >= 270
            return if (wide) WidgetFit(true, h >= 105, h >= 135, minOf(118, h - 28).coerceAtLeast(44))
            else WidgetFit(false, h >= 150, true, minOf(92, w - 120, h - if (h >= 150) 68 else 50).coerceAtLeast(44))
        }
    }
}

class TaqatiWidget : AppWidgetProvider() {
    override fun onUpdate(ctx: Context, mgr: AppWidgetManager, ids: IntArray) {
        render(ctx, mgr, ids)
    }

    override fun onAppWidgetOptionsChanged(ctx: Context, mgr: AppWidgetManager, id: Int, options: Bundle) {
        render(ctx, mgr, intArrayOf(id))
    }

    companion object {
        private const val KEY = "widget"

        // ألوان ثابتة لكل مفهوم كما في الوضع الليلي للتطبيق
        private val LIVE = intArrayOf(Color.parseColor("#19B6A8"), Color.parseColor("#2FC77F"), Color.parseColor("#F0B43A"))
        private val LOW = intArrayOf(Color.parseColor("#FB923C"), Color.parseColor("#F43F5E"), Color.parseColor("#F43F5E"))
        private val OFF = intArrayOf(Color.parseColor("#8E959C"), Color.parseColor("#8E959C"), Color.parseColor("#8E959C"))
        private val TRACK = Color.parseColor("#1FFFFFFF")
        private val WHITE = Color.WHITE
        private val MUTED = Color.parseColor("#AAB2BA")
        private val LOAD = Color.parseColor("#8FD0FF")
        private val PV = Color.parseColor("#FFD377")

        // عزل اتجاه النسبة حتى لا تظهر «%67» في واجهة عربية
        private val LRI = Char(0x2066)
        private val PDI = Char(0x2069)

        private fun allIds(ctx: Context, mgr: AppWidgetManager) = mgr.getAppWidgetIds(ComponentName(ctx, TaqatiWidget::class.java))

        /** يمسح القراءة (خروج أو تبديل جهاز) فلا تبقى قراءة جهاز سابق على الشاشة */
        fun clear(ctx: Context) {
            MonitorStore.prefs(ctx).edit().remove(KEY).apply()
            val mgr = AppWidgetManager.getInstance(ctx)
            render(ctx, mgr, allIds(ctx, mgr))
        }

        /** يحفظ الحالة ويحدّث كل نسخ الأداة على الشاشة (إن وُجدت) */
        fun push(ctx: Context, s: WidgetState) {
            MonitorStore.prefs(ctx).edit().putString(KEY, s.toJson()).apply()
            val mgr = AppWidgetManager.getInstance(ctx)
            render(ctx, mgr, allIds(ctx, mgr))
        }

        private fun render(ctx: Context, mgr: AppWidgetManager, ids: IntArray) {
            if (ids.isEmpty()) return
            val prefs = MonitorStore.prefs(ctx)
            val cfg = try { JSONObject(prefs.getString(MonitorStore.CONFIG, "{}") ?: "{}") } catch (e: Exception) { JSONObject() }
            val s = WidgetState.fromJson(prefs.getString(KEY, null))?.revalidated(System.currentTimeMillis(), cfg.optInt("staleMin", 15))
            ids.forEach { mgr.updateAppWidget(it, views(ctx, s, fit(ctx, mgr, it), cfg.optInt("lowSoc", 30))) }
        }

        /** المقاس الفعلي: في الوضع العمودي العرض الأدنى والارتفاع الأقصى، والعكس أفقياً */
        private fun fit(ctx: Context, mgr: AppWidgetManager, id: Int): WidgetFit {
            val o = mgr.getAppWidgetOptions(id)
            val land = ctx.resources.configuration.orientation == Configuration.ORIENTATION_LANDSCAPE
            val w = o.getInt(if (land) AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH else AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH)
            val h = o.getInt(if (land) AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT else AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT)
            return WidgetFit.of(if (w > 0) w else 320, if (h > 0) h else 150)
        }

        private fun views(ctx: Context, s: WidgetState?, fit: WidgetFit, lowSoc: Int): RemoteViews {
            val v = RemoteViews(ctx.packageName, if (fit.wide) R.layout.widget_taqati else R.layout.widget_taqati_small)
            val soc = s?.soc?.coerceIn(0, 100)
            val live = s != null && !s.stale
            val colors = if (!live) OFF else if (soc != null && soc <= lowSoc) LOW else LIVE
            v.setImageViewBitmap(R.id.w_ring, ring(ctx, fit.ringDp, soc ?: 0, colors))
            v.setTextViewText(R.id.w_soc, soc?.let { "$LRI$it%$PDI" } ?: "—")
            v.setTextViewTextSize(R.id.w_soc, TypedValue.COMPLEX_UNIT_DIP, fit.ringDp * 0.26f)
            v.setTextViewText(R.id.w_state, if (s == null) "طاقتي" else WidgetText.headline(s))
            v.setTextViewText(R.id.w_bat, if (s == null) "افتح التطبيق مرة لتظهر القراءات" else WidgetText.detail(s, DateFormat.is24HourFormat(ctx)))
            v.setViewVisibility(R.id.w_bat, if (fit.showDetail) View.VISIBLE else View.GONE)
            v.setTextViewText(R.id.w_load, big(WidgetText.watts(s?.loadW)))
            v.setTextViewText(R.id.w_pv, big(WidgetText.watts(s?.pvW)))
            v.setViewVisibility(R.id.w_pv_row, if (fit.showPv) View.VISIBLE else View.GONE)
            // قراءة قديمة: الأرقام باهتة حتى لا تبدو حيّة
            v.setTextColor(R.id.w_soc, if (live) WHITE else MUTED)
            v.setTextColor(R.id.w_load, if (live) LOAD else MUTED)
            v.setTextColor(R.id.w_pv, if (live) PV else MUTED)
            val open = PendingIntent.getActivity(
                ctx, 1, Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
            v.setOnClickPendingIntent(android.R.id.background, open)
            return v
        }

        /** الرقم كبير والوحدة أصغر */
        private fun big(text: String): CharSequence {
            val at = text.indexOf(' ')
            if (at < 0) return text
            return SpannableString(text).apply { setSpan(RelativeSizeSpan(0.65f), at, text.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE) }
        }

        /** حلقة الشحن: تبدأ من الأعلى مع عقارب الساعة، وتتدرج ألوانها على الجزء المملوء */
        private fun ring(ctx: Context, dp: Int, soc: Int, colors: IntArray): Bitmap {
            val px = (dp * ctx.resources.displayMetrics.density).toInt().coerceIn(60, 420)
            val bmp = Bitmap.createBitmap(px, px, Bitmap.Config.ARGB_8888)
            val c = Canvas(bmp)
            val stroke = px * 0.105f
            val mid = px / 2f
            val box = RectF(stroke / 2 + 1, stroke / 2 + 1, px - stroke / 2 - 1, px - stroke / 2 - 1)
            val p = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; strokeWidth = stroke; strokeCap = Paint.Cap.ROUND; color = TRACK }
            c.drawArc(box, 0f, 360f, false, p)
            if (soc <= 0) return bmp
            val sweep = soc / 100f
            // نبدأ التدرج قبل البداية بقليل حتى لا يظهر لون النهاية في طرف الحلقة المستدير
            p.shader = SweepGradient(mid, mid, intArrayOf(colors[0], colors[0], colors[1], colors[2], colors[2]),
                floatArrayOf(0f, 0.05f, 0.05f + sweep * 0.5f * 0.9f, 0.05f + sweep * 0.9f, 1f)).apply {
                setLocalMatrix(Matrix().apply { setRotate(-90f - 18f, mid, mid) })
            }
            c.drawArc(box, -90f, 360f * sweep, false, p)
            return bmp
        }
    }
}
