package io.duckpanel.rn

/** The signal handler in `libduckpanel_rn.so`. Never throws: a missing library turns it off for good. */
internal object NativeCrashes {
  private var unavailable = false
  private var installed = false

  @Synchronized fun install(path: String): Boolean {
    if (unavailable || installed) return installed
    installed = runCatching {
      System.loadLibrary("duckpanel_rn")
      nativeInstall(path)
    }.getOrElse {
      unavailable = true
      false
    }
    return installed
  }

  @Synchronized fun setContext(bytes: ByteArray) {
    if (installed) runCatching { nativeSetContext(bytes) }
  }

  @Synchronized fun uninstall() {
    if (installed) runCatching { nativeUninstall() }
    installed = false
  }

  @JvmStatic private external fun nativeInstall(path: String): Boolean

  @JvmStatic private external fun nativeSetContext(bytes: ByteArray)

  @JvmStatic private external fun nativeUninstall()
}
