package io.github.akhlaquea01.myfin.capture;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Bundle;

import androidx.core.app.RemoteInput;

/**
 * Takes the "What was it for?" reply typed into MyFin's alert right after a payment, while the
 * user still remembers, and hands it to {@link CaptureIntake} to be sealed and queued like a
 * captured message. The app attaches it to that payment's entry on the next unlock. Never logs.
 */
public class CaptureNoteReceiver extends BroadcastReceiver {
    static final String ACTION_ADD_NOTE = "io.github.akhlaquea01.myfin.capture.ADD_NOTE";
    /** When the payment the note is about reached the phone: its capture's receivedAt. */
    static final String EXTRA_FOR_RECEIVED_AT = "forReceivedAt";
    static final String REPLY_KEY = "note";
    static final int MAX_NOTE_LENGTH = 200;

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || !ACTION_ADD_NOTE.equals(intent.getAction())) return;
        long forReceivedAt = intent.getLongExtra(EXTRA_FOR_RECEIVED_AT, 0L);
        Bundle results = RemoteInput.getResultsFromIntent(intent);
        CharSequence typed = results != null ? results.getCharSequence(REPLY_KEY) : null;
        String note = typed != null ? typed.toString().trim() : "";
        if (note.length() > MAX_NOTE_LENGTH) note = note.substring(0, MAX_NOTE_LENGTH);

        boolean saved = forReceivedAt > 0 && !note.isEmpty()
                && CaptureIntake.captureNote(context, note, forReceivedAt);
        // The alert must be re-posted either way, or Android keeps showing the reply as sending.
        CaptureNotifier.afterReply(context, CaptureQueue.get(context).count(), saved);
    }
}
