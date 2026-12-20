package com.akiba.ordertracking

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record

class OrderDisplay : Record {
  @Field val title: String = ""
  @Field val merchant: String? = null
  @Field val checked: List<String> = emptyList()
  @Field val completed: Int = 0
  @Field val steps: Int = 0
}

class OrderLiveNotificationModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("AkibaOrderLiveNotification")

    // Run both the background task and foreground reconciliation on the same
    // queue so an older push cannot race a newer app response into the shade.
    AsyncFunction("setOwner") { owner: String? ->
      val context = appContext.reactContext ?: return@AsyncFunction
      val state = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
      if (state.getString("owner", null) != owner) {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return@AsyncFunction
        manager.activeNotifications.filter { it.tag?.startsWith(TAG_PREFIX) == true }
          .forEach { manager.cancel(it.tag, it.id) }
        state.edit().clear().putString("owner", owner).apply()
      }
    }.runOnQueue(expo.modules.kotlin.functions.Queues.MAIN)

    AsyncFunction("show") { owner: String, orderId: String, version: Int, observedAt: Double,
      title: String, deadline: Double?, promoted: Boolean, ended: Boolean ->
      render(owner, orderId, version, observedAt, title, null, emptyList(), 0, 0, deadline, promoted, ended)
    }.runOnQueue(expo.modules.kotlin.functions.Queues.MAIN)

    AsyncFunction("showWithProgress") { owner: String, orderId: String, version: Int, observedAt: Double,
      content: OrderDisplay, deadline: Double?, promoted: Boolean, ended: Boolean ->
      render(owner, orderId, version, observedAt, content.title, content.merchant, content.checked,
        content.completed, content.steps, deadline, promoted, ended)
    }.runOnQueue(expo.modules.kotlin.functions.Queues.MAIN)
  }

  private fun render(owner: String, orderId: String, version: Int, observedAt: Double, title: String,
    merchant: String?, checked: List<String>, completed: Int, steps: Int, deadline: Double?, promoted: Boolean, ended: Boolean) {
    val context = appContext.reactContext ?: return
    val state = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
    if (owner != state.getString("owner", null) || !ORDER_ID.matches(orderId)) return
    val manager = context.getSystemService(NotificationManager::class.java) ?: return
    val tag = TAG_PREFIX + orderId
    val stamp = observedAt.toLong()
    val priorVersion = state.getInt("$tag-version", -1)
    if (version < priorVersion || (version == priorVersion && stamp < state.getLong("$tag-stamp", 0L))) return
    val signature = "$version|$title|$merchant|$checked|$completed|$steps|$deadline|$promoted|$ended"
    if (ended) manager.cancel(tag, ID)
    if (ended || signature == state.getString("$tag-signature", null)) {
      state.edit().putInt("$tag-version", version).putLong("$tag-stamp", stamp).putString("$tag-signature", signature).apply()
      return
    }
    if (!manager.areNotificationsEnabled()) return
    manager.createNotificationChannel(NotificationChannel(CHANNEL, "Order tracking", NotificationManager.IMPORTANCE_DEFAULT).apply {
      setSound(null, null)
      enableVibration(false)
    })
    val intent = Intent(Intent.ACTION_VIEW, Uri.parse("akiba://profile/orders/$orderId")).setPackage(context.packageName)
    val tap = PendingIntent.getActivity(context, ID, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    val icon = context.resources.getIdentifier("notification_icon", "drawable", context.packageName)
    val promotion = promoted && NotificationManagerCompat.from(context).canPostPromotedNotifications()
    val builder = NotificationCompat.Builder(context, CHANNEL)
      .setSmallIcon(if (icon == 0) android.R.drawable.ic_dialog_info else icon)
      .setColor(TEAL)
      .setContentTitle(merchant?.takeIf { it.isNotBlank() }?.let { "Order from $it" } ?: "Akiba order")
      .setContentText(title)
      .setContentIntent(tap)
      .addAction(0, "View order", tap)
      .setOnlyAlertOnce(true)
      .setSilent(true)
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setCategory(NotificationCompat.CATEGORY_STATUS)
      .setOngoing(promotion)
      .setTimeoutAfter(if (promoted) 7_200_000L else 28_800_000L)
    if (deadline != null && deadline > System.currentTimeMillis()) {
      builder.setWhen(deadline.toLong()).setUsesChronometer(true).setChronometerCountDown(true)
    } else builder.setShowWhen(false)
    if (promotion) {
      builder.setRequestPromotedOngoing(true)
    }
    if (steps in 3..4 && completed in 0 until steps) {
      val checkpoints = checked.take(3).joinToString(" · ") { "✓ $it" }
      builder.setSubText(checkpoints.ifEmpty { "Step ${completed + 1} of $steps" })
      if (Build.VERSION.SDK_INT >= 36) {
        val progress = NotificationCompat.ProgressStyle()
          .setProgressSegments(List(steps) { NotificationCompat.ProgressStyle.Segment(100).setColor(TEAL) })
          .setProgressPoints((1 until steps).map { NotificationCompat.ProgressStyle.Point(it * 100).setColor(TEAL) })
          .setProgress(completed * 100 + 50)
        builder.setStyle(progress)
      } else builder.setProgress(steps * 2, completed * 2 + 1, false)
    }
    manager.notify(tag, ID, builder.build())
    state.edit().putInt("$tag-version", version).putLong("$tag-stamp", stamp).putString("$tag-signature", signature).apply()
  }

  companion object {
    private const val STORE = "akiba-order-live"
    private const val CHANNEL = "akiba-orders-live"
    private const val TAG_PREFIX = "akiba-order:"
    private const val ID = 1
    private val TEAL = Color.rgb(35, 141, 157)
    private val ORDER_ID = Regex("^[0-9a-fA-F-]{36}$")
  }
}
