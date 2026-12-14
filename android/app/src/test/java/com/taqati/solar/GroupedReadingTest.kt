package com.taqati.solar

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class GroupedReadingTest {
    private val now = 1800000000000L
    private val raw = now - 18000000L - 120000L
    private val cfg = MonitorConfig("s")
    private val clock = JSONObject().put("confirmed", true).put("epoch", true)
        .put("start", raw - 86400000L).put("offset", 0L).put("delta", 18000000L)
    private val data = JSONObject("""{"gts":"$raw","sn":"s","pars":{"bt_":[
        {"id":"bt_grid_voltage","val":"212","unit":"V"},
        {"id":"bt_battery_capacity","val":"99"},
        {"par":"bt_load_active_power_sole","val":"1509"},
        {"id":"bt_input_power","val":"1","unit":"kW"},
        {"id":"bt_output_load_percent","val":"99"}]}}""")

    @Test fun confirmedFallbackOnlyForMonitoring() {
        val urls = mutableListOf<String>()
        val client = WatchPowerClient(Session("dess","u","h","TOKEN","SECRET",Long.MAX_VALUE), { url ->
            urls += url
            if (url.contains("action=querySPDeviceLastData")) """{"err":0,"dat":$data}"""
            else """{"err":3,"desc":"ERR_SYSTEM_EXCEPTION"}"""
        }, { now })
        val s = client.monitorSnapshot(Device("p","s","2451","1"), cfg, clock)!!
        assertEquals(3, urls.size)
        assertTrue(s.grouped)
        assertEquals(now - 120000L, s.tsRaw!!)
        assertEquals(1509.0, s.outW!!, 0.0)
        assertNull(s.pvW)
        val flags = JSONObject().put("faultCode","F01")
        val out = AlertEvaluator.evaluate(s, cfg, flags, now)
        assertEquals("F01", out.flags.getString("faultCode"))
        assertTrue(out.flags.getBoolean("overload"))
        assertTrue(AlertEvaluator.evaluate(s, cfg, out.flags, now).alerts.isEmpty())
    }

    @Test fun rejectsFrozenWrongDeviceAndUnconfirmedClock() {
        fun reject(d: JSONObject, c: JSONObject, t: Long) {
            try { GroupedReading.parse(d, "s", c, cfg, t); fail("unexpected reading") }
            catch (_: ApiException) { }
        }
        reject(data, clock, now + 13*60000L)
        reject(data, JSONObject(), now)
        reject(data, clock, now - 300000L)
        reject(data.put("sn","other"), clock, now)
    }
}
