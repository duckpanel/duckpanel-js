package io.duckpanel.rn

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class DuckpanelNativeModule : Module() {
  private var isStarted = false

  override fun definition() = ModuleDefinition {
    Name("DuckpanelNative")

    Function("version") { -> "1" }
    Function("started") { -> isStarted }
    Function("start") { _: Map<String, Any?> -> isStarted = true }
    Function("stop") { -> isStarted = false }
  }
}
