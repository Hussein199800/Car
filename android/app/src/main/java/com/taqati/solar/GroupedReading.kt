package com.taqati.solar

import org.json.JSONObject

/** مسار المراقبة فقط. لا يُستخدم لاتخاذ قرارات التحكم. */
internal object GroupedReading {
    private val fields = mapOf(
        "bt_grid_voltage" to ("Grid Voltage" to "V"),
        "gd_grid_rating_voltage" to ("Grid Rating Voltage" to "V"),
        "bt_battery_capacity" to ("Battery Capacity" to "%"),
        "bt_battery_voltage" to ("Battery Voltage" to "V"),
        "bt_battery_charging_current" to ("Battery Charging Current" to "A"),
        "bt_battery_discharge_current" to ("Battery Discharge Current" to "A"),
        "bt_load_active_power_sole" to ("AC Output Active Power" to "W"),
        "bt_output_load_percent" to ("Output Load Percent" to "%"),
        "bt_input_power" to ("PV1 Input Power" to "W"),
    )
    private val numeric = Regex("-?[0-9]+([.][0-9]+)?")

    fun parse(data: JSONObject, sn: String, clock: JSONObject, cfg: MonitorConfig, now: Long): Snapshot {
        fun reject(): Nothing = throw ApiException("لا توجد قراءة مجمّعة حديثة مطابقة")
        if (sn.isBlank() || cfg.sn != sn || data.optString("sn").trim().let { it.isNotEmpty() && it != sn }) reject()
        val raw = data.optString("gts").takeIf { it.matches(Regex("[0-9]{13}")) }?.toLongOrNull() ?: reject()
        val delta = clock.optLong("delta", 0L)
        val start = clock.optLong("start", 0L)
        if (!clock.optBoolean("confirmed") || !clock.optBoolean("epoch") ||
            clock.optLong("offset", Long.MIN_VALUE) != cfg.tzOffsetMs ||
            delta !in -50400000L..50400000L || delta == 0L || delta % 900000L != 0L ||
            start <= 0L || raw / 1000 < start / 1000) reject()
        fun fresh(t: Long) = now - t >= -ControlEngine.FUTURE_TOLERANCE_MS && now - t < cfg.staleMin * 60000L
        val ts = if (fresh(raw)) raw else raw + delta
        if (!fresh(ts)) reject()
        val groups = data.optJSONObject("pars") ?: reject()
        val points = mutableListOf<Point>()
        for (key in groups.keys()) {
            val group = groups.optJSONArray(key) ?: continue
            for (i in 0 until group.length()) {
                val row = group.optJSONObject(i) ?: continue
                val (title, unit) = fields[row.optString("id")] ?: fields[row.optString("par")] ?: continue
                val value = row.optString("val").trim()
                val actual = row.optString("unit").trim()
                if (actual.isNotEmpty() && !actual.equals(unit, true)) continue
                if (numeric.matches(value) && value.toDoubleOrNull()?.isFinite() == true) points.add(Point(title, value))
            }
        }
        val s = AlertEvaluator.snapshot(points)
        if (listOf(s.gridV, s.soc, s.outW, s.pvW).all { it == null }) reject()
        return s.copy(tsRaw = ts - cfg.tzOffsetMs, grouped = true)
    }
}
