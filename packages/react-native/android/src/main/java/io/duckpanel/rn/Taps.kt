package io.duckpanel.rn

import android.app.Activity
import android.graphics.Matrix
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.Window
import android.widget.EditText

internal object Taps {
  private var window: Window? = null
  private var observer: Observer? = null
  private var emit: ((Map<String, Any>) -> Unit)? = null
  private val identifier = Regex("[A-Za-z][A-Za-z_-]{0,39}")

  fun resume(activity: Activity) {
    detach()
    window = activity.window
    enable(emit)
  }

  fun pause(activity: Activity) {
    if (window !== activity.window) return
    detach()
    window = null
  }

  private fun detach() {
    val old = observer ?: return
    old.active = false
    if (window?.callback === old) window?.callback = old.original
    observer = null
  }

  fun enable(send: ((Map<String, Any>) -> Unit)?) {
    detach()
    emit = send
    if (send == null) return
    val w = window ?: return
    val original = w.callback ?: return
    observer = Observer(original, w.decorView)
    w.callback = observer
  }

  private class Observer(val original: Window.Callback, val root: View) : Window.Callback by original {
    var active = true
    private val marker = Screenshots.tagId(root.context)
    private val testId = Screenshots.tagId(root.context, "react_test_id")
    private val slop = ViewConfiguration.get(root.context).scaledTouchSlop
    private var startX = 0f
    private var startY = 0f
    private var target: String? = null

    override fun dispatchTouchEvent(event: MotionEvent): Boolean {
      if (active) runCatching { observe(event) }.onFailure { target = null }
      return original.dispatchTouchEvent(event)
    }

    private fun observe(event: MotionEvent) {
      val x = event.x
      val y = event.y
      if (event.actionMasked == MotionEvent.ACTION_DOWN) {
        startX = x
        startY = y
        target = if (event.pointerCount == 1 && marker != 0) hit(root, x, y)?.targetName() else null
        return
      }
      val name = target ?: return
      val dx = x - startX
      val dy = y - startY
      if (event.pointerCount != 1 || event.actionMasked == MotionEvent.ACTION_CANCEL ||
          event.eventTime - event.downTime >= ViewConfiguration.getLongPressTimeout() ||
          dx * dx + dy * dy > slop * slop) {
        target = null
      } else if (event.actionMasked == MotionEvent.ACTION_UP) {
        target = null
        val dp = root.resources.displayMetrics.density.toDouble()
        emit?.invoke(mapOf("x" to x / dp, "y" to y / dp, "width" to root.width / dp,
          "height" to root.height / dp, "target" to name))
      }
    }

    private fun hit(view: View, x: Float, y: Float): View? {
      if (!view.isShown || view.alpha == 0f || x < 0 || y < 0 || x >= view.width || y >= view.height) return null
      if (view is ViewGroup) {
        var top: View? = null
        var z = Float.NEGATIVE_INFINITY
        for (i in view.childCount - 1 downTo 0) {
          val child = view.getChildAt(i)
          if (child.z <= z) continue
          val point = floatArrayOf(x + view.scrollX - child.left, y + view.scrollY - child.top)
          if (!child.matrix.isIdentity) {
            val inverse = Matrix()
            if (!child.matrix.invert(inverse)) continue
            inverse.mapPoints(point)
          }
          top = hit(child, point[0], point[1]) ?: continue
          z = child.z
        }
        if (top != null) return top
      }
      return view
    }

    private fun View.targetName(): String? {
      var id: String? = null
      var view: View? = this
      while (view != null) {
        if (view is EditText || view.getTag(marker) == "duckpanel-no-frustration") return null
        if (id == null && testId != 0) id = (view.getTag(testId) as? String)?.takeIf(identifier::matches)
        view = view.parent as? View
      }
      return (javaClass.simpleName + (id?.let { "#$it" } ?: "")).take(120)
    }
  }
}
