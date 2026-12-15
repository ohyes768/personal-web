package cn.duomi77.clipboardsync

import cn.duomi77.clipboardsync.background.shouldResume
import cn.duomi77.clipboardsync.nfc.TagVerifier
import cn.duomi77.clipboardsync.sync.ReceiveStatus
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NfcRecoveryTest {
    @Test fun verifiedHyperOsLaunchIsRealEvenWithoutRawTag() {
        assertFalse(TagVerifier.isSimulation(debug = true, verified = true, hasTagData = false))
        assertFalse(TagVerifier.isSimulation(debug = true, verified = false, hasTagData = true))
        assertFalse(TagVerifier.isSimulation(debug = false, verified = false, hasTagData = false))
        assertTrue(TagVerifier.isSimulation(debug = true, verified = false, hasTagData = false))
    }

    @Test fun onlyResumeStoppedServiceWhenEnabled() {
        assertTrue(shouldResume(true, ReceiveStatus.Stopped))
        assertFalse(shouldResume(false, ReceiveStatus.Stopped))
        assertFalse(shouldResume(true, ReceiveStatus.Connecting))
        assertFalse(shouldResume(true, ReceiveStatus.Connected(1)))
        assertFalse(shouldResume(true, ReceiveStatus.Reconnecting(1, 1000)))
        assertFalse(shouldResume(true, ReceiveStatus.Failed("auth")))
    }
}
