package com.taqati.solar

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WidgetTest {
    @Test fun failedFetchRevalidatesCachedWidget() {
        val s = WidgetState(60, -1000, 1200, 200, false, 1_000_000L)
        assertEquals(false, s.revalidated(1_000_000L + 14*60_000L, 15).stale)
        assertEquals(true, s.revalidated(1_000_000L + 15*60_000L, 15).stale)
        assertEquals(true, s.copy(at = 0).revalidated(1_000_000L,15).stale)
    }

    @Test
    fun wattsUseArabicUnitsAndLatinDigits() {
        assertEquals("408 واط", WidgetText.watts(408))
        assertEquals("4.2 ك.واط", WidgetText.watts(4230))
        assertEquals("—", WidgetText.watts(null))
    }

    @Test
    fun batteryLineFollowsDirectionAndStaleness() {
        val base = WidgetState(67, 428, 178, 630, false, 0)
        assertEquals("تشحن 428 واط", WidgetText.battery(base))
        assertEquals("تُفرّغ 265 واط", WidgetText.battery(base.copy(batW = -265)))
        assertEquals("مستقرة", WidgetText.battery(base.copy(batW = 3)))
        assertEquals("آخر قيمة مسجّلة", WidgetText.battery(base.copy(stale = true)))
        assertEquals("غير متصل", WidgetText.headline(base.copy(stale = true)))
        // وقت مجهول لا يظهر كساعة (لا 1970)، ويُعدّ قراءة غير حية
        val unknown = base.copy(at = 0)
        assertEquals("وقت القراءة غير معروف", WidgetText.detail(unknown.copy(stale = true), true))
        assertTrue(unknown.revalidated(System.currentTimeMillis(), 15).stale)
    }

    @Test
    fun stateSurvivesStorageIncludingMissingValues() {
        val s = WidgetState(53, null, 1730, null, true, 123L)
        assertEquals(s, WidgetState.fromJson(s.toJson()))
        assertNull(WidgetState.fromJson("not json"))
    }

    @Test
    fun headlineTellsHowLongTheBatteryLasts() {
        // 48 فولت × 100 أمبير ساعة، حتى 20%: 2256 واط ساعة على 430 واط
        val s = WidgetState(67, -430, 640, 230, false, 1L, 4800, 20)
        assertEquals("تكفي نحو 5 ساعات", WidgetText.headline(s))
        assertEquals("تكفي نحو ساعتين", WidgetText.headline(s.copy(batW = -1130)))
        assertEquals("تكفي نحو 30 دقيقة", WidgetText.headline(s.copy(batW = -4500)))
        assertEquals("تكفي نحو 10 دقائق", WidgetText.headline(s.copy(soc = 24, batW = -1150)))
        assertEquals("تكفي نحو يومين وأكثر", WidgetText.headline(s.copy(batW = -20)))
        assertEquals("بلغت حد التفريغ", WidgetText.headline(s.copy(soc = 20)))
        assertEquals("تمتلئ خلال 3 ساعات", WidgetText.headline(s.copy(batW = 530)))
        assertEquals("البطارية ممتلئة", WidgetText.headline(s.copy(soc = 100, batW = 60)))
        assertEquals("البطارية مستقرة", WidgetText.headline(s.copy(batW = 0)))
        // بلا سعة مُدخلة لا نخمّن مدة
        assertEquals("البطارية تُفرّغ", WidgetText.headline(s.copy(batWh = null)))
        assertEquals("البطارية تشحن", WidgetText.headline(s.copy(batW = 530, batWh = null)))
        assertEquals("البطارية", WidgetText.headline(s.copy(batW = null)))
    }

    @Test
    fun detailShowsClockInBothFormats() {
        val at = java.util.Calendar.getInstance().apply { clear(); set(2026, 11, 24, 15, 5) }.timeInMillis
        val s = WidgetState(67, -430, 640, 230, false, at)
        assertEquals("تُفرّغ 430 واط · 15:05", WidgetText.detail(s, true))
        assertEquals("تُفرّغ 430 واط · 3:05 م", WidgetText.detail(s, false))
        assertEquals("آخر قراءة 15:05", WidgetText.detail(s.copy(stale = true), true))
    }

    @Test
    fun capacitySurvivesStorageAndOldStatesStillLoad() {
        val s = WidgetState(53, -100, 90, 0, false, 123L, 4800, 25)
        assertEquals(s, WidgetState.fromJson(s.toJson()))
        assertNull(WidgetState.fromJson("{\"soc\":53,\"batW\":1,\"loadW\":2,\"pvW\":3,\"stale\":false,\"at\":5}")!!.batWh)
    }

    @Test
    fun layoutFollowsTheSpace() {
        val four = WidgetFit.of(362, 164)
        assertTrue(four.wide && four.showDetail && four.showPv && four.ringDp == 118)
        val flat = WidgetFit.of(362, 88)
        assertTrue(flat.wide && !flat.showDetail && !flat.showPv && flat.ringDp <= 88 - 24)
        val small = WidgetFit.of(180, 164)
        assertTrue(!small.wide && small.showDetail && small.showPv)
        assertTrue(WidgetFit.of(180, 110).ringDp + 50 <= 110)
    }

    @Test
    fun snapshotReadsPanelPowerForWidget() {
        val s = AlertEvaluator.snapshot(listOf(Point("PV1 Charging Power", "630"), Point("PV2 Charging Power", "120")))
        assertEquals(750.0, s.pvW!!, 0.0)
    }
}
