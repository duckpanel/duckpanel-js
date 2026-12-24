package io.duckpanel.rn

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class DuckpanelNativeModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("DuckpanelNative")

    Function("version") { -> "1" }
    Function("start") { _: Map<String, Any?> -> }
    Function("stop") { -> }
  }
}
