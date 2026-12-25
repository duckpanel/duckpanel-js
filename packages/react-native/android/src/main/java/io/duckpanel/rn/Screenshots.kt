package io.duckpanel.rn

import android.app.Activity
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Rect
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.view.PixelCopy
import android.view.SurfaceView
import android.view.TextureView
import android.view.View
import android.view.ViewGroup
import android.view.ViewTreeObserver
import android.view.Window
import android.view.WindowManager
import android.webkit.WebView
import android.widget.ImageView
import android.widget.TextView
import java.io.ByteArrayOutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import kotlin.math.roundToInt

/**
 * The resumed activity's window, copied with `PixelCopy` (API 26+). With masking, every text, image, web, surface
 * and texture view, every leaf view that is not a known plain container (React Native can draw text without a
 * `TextView`) and every view marked masked is covered with a solid block, where it is now and where it was in the
 * last drawn frame, except inside a view marked unmasked. Nothing is returned when masking cannot be proven: below
 * API 26, no resumed window, `FLAG_SECURE`, a view marked no-capture shown, a view animation in progress, more than
 * 20,000 views, a layout or a draw pending, React Native's `nativeID` tag unknown, or a main thread busy past the
 * deadline.
 *
 * Lifecycle changes, [enable] and the capture itself run on the main thread.
 */
internal object Screenshots {
  private const val LIMIT = 20_000
  private const val NO_CAPTURE = "duckpanel-no-capture"
  private const val MASK = "duckpanel-mask"
  private const val UNMASK = "duckpanel-unmask"
  private const val COMPOSE = "androidx.compose.ui.platform.AndroidComposeView"

  // React Native's text views draw their text themselves; `ReactTextView` is a TextView, the prepared-layout one is not.
  private const val COMPOUND = "com.facebook.react.uimanager.ReactCompoundView"

  /**
   * Classes that draw nothing but a background and their children. A release build can rename an app's own and
   * React Native's classes, so a group that tells Android it draws nothing of its own (`willNotDraw`, a group's
   * default, which React Native's plain view keeps and its text views clear) is plain as well. A leaf of any other
   * class is covered.
   */
  private val plain = setOf(
    "android.view.View",
    "android.view.ViewGroup",
    "android.widget.FrameLayout",
    "android.widget.LinearLayout",
    "android.widget.RelativeLayout",
    "com.android.internal.policy.DecorView",
    "androidx.appcompat.widget.ContentFrameLayout",
    "androidx.appcompat.widget.FitWindowsFrameLayout",
    "androidx.appcompat.widget.FitWindowsLinearLayout",
    "androidx.appcompat.widget.ActionBarOverlayLayout",
    "com.facebook.react.ReactRootView",
    "com.facebook.react.runtime.ReactSurfaceView",
    "com.facebook.react.views.view.ReactViewGroup",
    "com.facebook.react.views.scroll.ReactScrollView",
    "com.facebook.react.views.scroll.ReactHorizontalScrollView",
    "com.facebook.react.views.scroll.ReactHorizontalScrollContainerView",
  )

  private val main = Handler(Looper.getMainLooper())
  private var enabled = false
  private var thread: HandlerThread? = null
  private var handler: Handler? = null
  private var nativeIdTag = 0
  private var resumed: Activity? = null
  private var decor: View? = null
  private var drawn: List<Rect>? = null
  private val listener = ViewTreeObserver.OnDrawListener {
    drawn = runCatching { decor?.rectangles(true) }.getOrNull()
  }

  fun enable(on: Boolean, context: Context?) {
    if (on == enabled) return
    if (!on || Build.VERSION.SDK_INT < 26 || context == null) {
      enabled = false
      detach()
      runCatching { thread?.quit() }
      thread = null
      handler = null
      return
    }
    enabled = true
    nativeIdTag = runCatching { tagId(context) }.getOrDefault(0)
    thread = HandlerThread("duckpanel-capture").apply { start() }
    handler = Handler(thread!!.looper)
    resumed?.let { attach(it) }
  }

  /**
   * The resource id React Native keeps a view's `nativeID` under (`setTag(R.id.view_tag_native_id, …)`). Library
   * resources are merged into the app's package.
   */
  private fun tagId(context: Context): Int {
    val id = context.resources.getIdentifier("view_tag_native_id", "id", context.packageName)
    if (id != 0) return id
    return runCatching { Class.forName("com.facebook.react.R\$id").getField("view_tag_native_id").getInt(null) }.getOrDefault(0)
  }

  fun resume(activity: Activity) {
    if (resumed === activity && (decor != null || !enabled)) return
    detach()
    resumed = activity
    if (enabled) attach(activity)
  }

  fun pause(activity: Activity) {
    if (resumed !== activity) return
    detach()
    resumed = null
  }

  private fun attach(activity: Activity) {
    runCatching {
      val root = activity.window?.decorView ?: return
      root.viewTreeObserver.addOnDrawListener(listener)
      decor = root
      root.invalidate()
    }.onFailure { detach() }
  }

  private fun detach() {
    val root = decor
    decor = null
    drawn = null
    if (root == null) return
    runCatching { root.viewTreeObserver.removeOnDrawListener(listener) }.onFailure {
      // Android forbids removing a draw listener during draw dispatch.
      root.post { runCatching { root.viewTreeObserver.removeOnDrawListener(listener) } }
    }
  }

  /** JPEG at quality 70 and, when that is above 300 KiB, also at 40. Called off the main thread. */
  fun capture(mask: Boolean): List<ByteArray>? {
    val image = bitmap(mask) ?: return null
    return try {
      val first = jpeg(image, 70) ?: return null
      if (first.size <= 307_200) listOf(first) else listOfNotNull(first, jpeg(image, 40))
    } finally {
      image.recycle()
    }
  }

  private fun jpeg(image: Bitmap, quality: Int): ByteArray? {
    val bytes = ByteArrayOutputStream()
    return if (image.compress(Bitmap.CompressFormat.JPEG, quality, bytes)) bytes.toByteArray() else null
  }

  private fun bitmap(mask: Boolean): Bitmap? {
    if (Build.VERSION.SDK_INT < 26) return null
    val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(1)
    val task = FutureTask { bitmap(mask, deadline) }
    return try {
      if (Looper.myLooper() == Looper.getMainLooper()) task.run() else main.post(task)
      task.get(deadline - System.nanoTime(), TimeUnit.NANOSECONDS)?.takeIf { System.nanoTime() < deadline }
    } catch (_: InterruptedException) {
      task.cancel(false)
      Thread.currentThread().interrupt()
      null
    } catch (_: Exception) {
      task.cancel(false)
      null
    }
  }

  private fun bitmap(mask: Boolean, deadline: Long): Bitmap? {
    if (!enabled || System.nanoTime() >= deadline || Build.VERSION.SDK_INT < 26) return null
    val handler = handler ?: return null
    if (nativeIdTag == 0) return null
    val window = resumed?.window ?: return null
    if (window.attributes.flags and WindowManager.LayoutParams.FLAG_SECURE != 0) return null
    val root = window.peekDecorView() ?: return null
    if (root.width == 0 || root.height == 0) return null
    if (root.isLayoutRequested || root.isDirty) return null
    if (root !== decor) return null
    val previous = drawn ?: return null
    val rectangles = root.rectangles(mask) ?: return null
    if (System.nanoTime() >= deadline) return null
    val image = Bitmap.createBitmap(root.width, root.height, Bitmap.Config.ARGB_8888)
    if (!copy(window, image, handler, deadline)) {
      image.recycle()
      return null
    }
    val canvas = Canvas(image)
    val black = Paint().apply { color = Color.BLACK }
    if (mask) previous.forEach { canvas.drawRect(it, black) }
    rectangles.forEach { canvas.drawRect(it, black) }
    val longest = maxOf(image.width, image.height)
    if (longest <= 1280) return image
    val scale = 1280.0 / longest
    val scaled = Bitmap.createScaledBitmap(image, (image.width * scale).roundToInt(), (image.height * scale).roundToInt(), true)
    if (scaled !== image) image.recycle()
    return scaled
  }

  private fun copy(window: Window, image: Bitmap, handler: Handler, deadline: Long): Boolean {
    if (Build.VERSION.SDK_INT < 26) return false
    val done = CountDownLatch(1)
    var success = false
    PixelCopy.request(window, image, {
      success = it == PixelCopy.SUCCESS
      done.countDown()
    }, handler)
    return try {
      done.await(deadline - System.nanoTime(), TimeUnit.NANOSECONDS) && success
    } catch (_: InterruptedException) {
      Thread.currentThread().interrupt()
      false
    }
  }

  private class Walk {
    var views = 0
    val rectangles = mutableListOf<Rect>()
  }

  private fun View.rectangles(mask: Boolean): List<Rect>? {
    val walk = Walk()
    if (!collect(mask, walk)) return null
    // Global visible rectangles are relative to the decor, which can pan with the keyboard.
    if (walk.rectangles.isNotEmpty()) {
      val location = IntArray(2)
      getLocationInWindow(location)
      walk.rectangles.forEach { it.offset(location[0], location[1]) }
    }
    return walk.rectangles
  }

  private fun View.collect(mask: Boolean, walk: Walk): Boolean {
    if (++walk.views > LIMIT) return false
    if (visibility != View.VISIBLE || alpha <= 0) return true
    if (animation?.let { !it.hasEnded() || it.fillAfter } == true) return false
    val marker = getTag(nativeIdTag) as? String
    if (marker == NO_CAPTURE) return false
    val checkMask = mask && marker != UNMASK
    val cover = checkMask && (marker == MASK || sensitive())
    if (cover) {
      val rect = Rect()
      if (getGlobalVisibleRect(rect)) {
        rect.inset(-1, -1)
        walk.rectangles.add(rect)
      }
    }
    // Even inside covered or unmasked groups, a no-capture marker vetoes the whole picture.
    if (this is ViewGroup) {
      for (i in 0 until childCount) {
        if (!getChildAt(i).collect(checkMask && !cover, walk)) return false
      }
    }
    return true
  }

  private fun View.sensitive(): Boolean {
    if (this is TextView || this is ImageView || this is WebView || this is SurfaceView || this is TextureView) return true
    var type: Class<*>? = javaClass
    while (type != null) {
      if (type.name == COMPOSE || type.interfaces.any { it.name == COMPOUND }) return true
      type = type.superclass
    }
    return leaf() && javaClass.name !in plain && !(this is ViewGroup && willNotDraw())
  }

  private fun View.leaf(): Boolean {
    if (this !is ViewGroup) return true
    for (i in 0 until childCount) if (getChildAt(i).visibility == View.VISIBLE) return false
    return true
  }
}
