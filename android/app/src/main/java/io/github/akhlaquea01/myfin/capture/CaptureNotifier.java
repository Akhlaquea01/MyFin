package io.github.akhlaquea01.myfin.capture;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.RemoteInput;

import java.text.DateFormat;
import java.util.Date;

import io.github.akhlaquea01.myfin.R;

/**
 * The one alert MyFin posts: "N new transactions to review", with a "What was it for?" reply for
 * the latest payment. It says how many are waiting and nothing else — no amount, no merchant — and
 * is marked private so the lock screen shows only a generic line. One fixed notification id, updated in place, so a burst of messages is one alert.
 */
final class CaptureNotifier {
    private static final String CHANNEL_ID = "capture_review";
    private static final int NOTIFICATION_ID = 7101;

    /** Set while the app is on screen; the page tells the user itself, so no alert is needed. */
    private static volatile boolean appInForeground = false;

    private CaptureNotifier() {}

    static void setAppInForeground(boolean foreground) {
        appInForeground = foreground;
    }

    static boolean isAppInForeground() {
        return appInForeground;
    }

    /**
     * Posts or updates the alert. {@code latestReceivedAt} is the payment just captured: the alert
     * then offers a "What was it for?" reply for it, so the reason is written down while it is
     * still remembered instead of guessed at days later in Review.
     */
    static void notifyPending(Context context, int pending, long latestReceivedAt) {
        if (pending <= 0 || appInForeground) return;
        post(context, pending == 1
                ? "1 new transaction to review"
                : pending + " new transactions to review", latestReceivedAt);
    }

    /** Re-posts the alert after a reply, which Android otherwise keeps showing as sending. */
    static void afterReply(Context context, int pending, boolean saved) {
        if (pending <= 0 && saved) {
            cancel(context);
            return;
        }
        String result = saved ? "Note saved" : "Couldn't save the note";
        if (pending > 0) {
            result += pending == 1 ? " · 1 transaction to review" : " · " + pending + " transactions to review";
        }
        post(context, result, 0L);
    }

    private static void post(Context context, String text, long replyForReceivedAt) {
        try {
            Context app = context.getApplicationContext();
            NotificationManagerCompat manager = NotificationManagerCompat.from(app);
            if (!manager.areNotificationsEnabled()) return;
            ensureChannel(app);

            Intent launch = app.getPackageManager().getLaunchIntentForPackage(app.getPackageName());
            PendingIntent open = null;
            if (launch != null) {
                launch.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
                open = PendingIntent.getActivity(
                        app, 0, launch, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            }

            Notification publicVersion = new NotificationCompat.Builder(app, CHANNEL_ID)
                    .setSmallIcon(R.drawable.ic_stat_myfin)
                    .setContentTitle("MyFin")
                    .setContentText("Transactions to review")
                    .build();
            NotificationCompat.Builder builder = new NotificationCompat.Builder(app, CHANNEL_ID)
                    .setSmallIcon(R.drawable.ic_stat_myfin)
                    .setContentTitle("MyFin")
                    .setContentText(text)
                    .setContentIntent(open)
                    .setAutoCancel(true)
                    .setOnlyAlertOnce(true)
                    .setCategory(NotificationCompat.CATEGORY_STATUS)
                    .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                    .setPublicVersion(publicVersion);
            if (replyForReceivedAt > 0) builder.addAction(noteAction(app, replyForReceivedAt));
            manager.notify(NOTIFICATION_ID, builder.build());
        } catch (SecurityException e) {
            // POST_NOTIFICATIONS not granted: the queue still fills, and the app shows the new
            // entries the next time it is opened.
        }
    }

    /** Inline reply. Names the payment by its time only: the alert never shows amount or payee. */
    private static NotificationCompat.Action noteAction(Context app, long forReceivedAt) {
        String time = DateFormat.getTimeInstance(DateFormat.SHORT).format(new Date(forReceivedAt));
        RemoteInput input = new RemoteInput.Builder(CaptureNoteReceiver.REPLY_KEY)
                .setLabel("What was the " + time + " payment for?")
                .build();
        Intent intent = new Intent(app, CaptureNoteReceiver.class)
                .setAction(CaptureNoteReceiver.ACTION_ADD_NOTE)
                .putExtra(CaptureNoteReceiver.EXTRA_FOR_RECEIVED_AT, forReceivedAt);
        // The reply is written into the intent, so it must be mutable; it is explicit, so only
        // MyFin's receiver can get it.
        int flags = PendingIntent.FLAG_UPDATE_CURRENT
                | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S ? PendingIntent.FLAG_MUTABLE : 0);
        PendingIntent reply = PendingIntent.getBroadcast(app, 1, intent, flags);
        return new NotificationCompat.Action.Builder(0, "What was it for?", reply)
                .addRemoteInput(input)
                .setAllowGeneratedReplies(false)
                .build();
    }

    static void cancel(Context context) {
        NotificationManagerCompat.from(context.getApplicationContext()).cancel(NOTIFICATION_ID);
    }

    private static void ensureChannel(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null || manager.getNotificationChannel(CHANNEL_ID) != null) return;
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID, "New transactions", NotificationManager.IMPORTANCE_DEFAULT);
        channel.setDescription("Tells you how many captured transactions are waiting in Review.");
        channel.setLockscreenVisibility(Notification.VISIBILITY_PRIVATE);
        manager.createNotificationChannel(channel);
    }
}
